import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

import { ProviderFault, record, remoteFault } from "./protocol";

import type {
  Provider,
  ProviderRoundEvent,
  ProviderRoundRequest,
} from "@pilot/agent-runtime";

export type ProviderPost = (
  url: URL,
  init: { headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<Response>;

const DIRECT_POST: ProviderPost = (url, { headers, body, signal }) =>
  new Promise((resolve, reject) => {
    const send = url.protocol === "http:" ? httpRequest : httpsRequest;
    const request = send(
      url,
      { method: "POST", headers, signal, agent: false },
      (incoming) => {
        const status = incoming.statusCode;
        if (status === undefined || status < 200 || status > 599) {
          incoming.destroy();
          reject(new ProviderFault("protocol_error"));
          return;
        }
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (typeof value === "string") {
            responseHeaders.set(key, value);
          } else if (value) {
            for (const part of value) {
              responseHeaders.append(key, part);
            }
          }
        }
        if ([204, 205, 304].includes(status)) {
          incoming.resume();
          resolve(new Response(null, { status, headers: responseHeaders }));
          return;
        }
        resolve(
          new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, {
            status,
            headers: responseHeaders,
          }),
        );
      },
    );
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      reject(new ProviderFault("protocol_error"));
    });
    request.on("error", reject);
    request.end(body);
  });

export function endpointUrl(input: string, localOnly: boolean): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Invalid provider endpoint.");
  }
  if (url.hostname === "localhost") {
    url.hostname = "127.0.0.1";
  }
  const loopback =
    url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    !["http:", "https:"].includes(url.protocol) ||
    ((localOnly || url.protocol === "http:") && !loopback)
  ) {
    throw new Error("Invalid provider endpoint.");
  }
  return url;
}

async function errorCode(response: Response): Promise<unknown> {
  try {
    const body = record(await response.json());
    if (typeof body.error === "string") {
      if (/context length|context window/i.test(body.error)) {
        return "context_length_exceeded";
      }
      if (/model .*not found/i.test(body.error)) {
        return "model_not_found";
      }
      return undefined;
    }
    return record(body.error).code;
  } catch {
    return undefined;
  }
}

async function postRound(
  endpoint: URL,
  post: ProviderPost,
  init: Parameters<ProviderPost>[1],
): Promise<Response> {
  let target = endpoint;
  for (let redirects = 0; ; redirects++) {
    init.signal.throwIfAborted();
    const response = await post(target, init).catch(() => {
      throw new ProviderFault("transport", true);
    });
    if (response.status === 307 || response.status === 308) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      let next: URL;
      try {
        if (!location) {
          throw new Error();
        }
        next = new URL(location, target);
      } catch {
        throw new ProviderFault("protocol_error");
      }
      if (
        next.origin !== endpoint.origin ||
        next.username ||
        next.password ||
        redirects >= 4
      ) {
        throw new ProviderFault("protocol_error");
      }
      target = next;
      continue;
    }
    if (!response.ok) {
      const code =
        response.status === 400 ? await errorCode(response) : undefined;
      if (!response.bodyUsed) {
        await response.body?.cancel();
      }
      throw remoteFault(
        code,
        response.status,
        response.headers.get("retry-after"),
      );
    }
    return response;
  }
}

export function httpProvider(
  endpoint: URL,
  post: ProviderPost | undefined,
  headers: () => Record<string, string>,
  payload: (round: ProviderRoundRequest) => unknown,
  parse: (
    body: ReadableStream<Uint8Array>,
    round: ProviderRoundRequest,
  ) => AsyncIterable<ProviderRoundEvent>,
): Provider {
  return {
    async *streamRound(round) {
      try {
        const init = {
          body: JSON.stringify(payload(round)),
          signal: round.signal,
          headers: { "content-type": "application/json", ...headers() },
        };
        const response = await postRound(endpoint, post ?? DIRECT_POST, init);
        if (!response.body) {
          yield {
            type: "round_end",
            status: "incomplete",
            reason: "transport",
          };
          return;
        }
        try {
          for await (const event of parse(response.body, round)) {
            yield event;
            if (event.type === "round_end") {
              return;
            }
          }
        } catch (error) {
          if (error instanceof ProviderFault) {
            throw error;
          }
          yield {
            type: "round_end",
            status: "incomplete",
            reason: "transport",
          };
          return;
        }
        yield {
          type: "round_end",
          status: "incomplete",
          reason: "transport",
        };
        return;
      } catch (error) {
        const fault =
          error instanceof ProviderFault
            ? error
            : new ProviderFault("protocol_error");
        yield {
          type: "round_end",
          status: "failed",
          reason: fault.category,
          ...(fault.transient && !round.signal.aborted
            ? {
                retry:
                  fault.afterMs === undefined ? {} : { afterMs: fault.afterMs },
              }
            : {}),
        };
      }
    },
  };
}
