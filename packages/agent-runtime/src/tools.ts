import Ajv from "ajv";

import { awaitWithAbort, isNonnegativeSafeInteger } from "./turn-control";

import type { ValidateFunction } from "ajv";

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>> & {
    readonly type: "object";
  };
}

type ToolArguments = Readonly<Record<string, unknown>>;

export type ToolEffect = "read" | "write" | "execute" | "network";

export interface ToolRegistration extends ToolDefinition {
  readonly effects: readonly ToolEffect[];
  readonly handler: (
    args: ToolArguments,
    signal: AbortSignal,
  ) => string | Promise<string>;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export interface ToolResultMessage {
  readonly role: "tool";
  readonly callId: string;
  readonly name: string;
  readonly text: string;
  readonly isError: boolean;
  readonly truncated?: true;
}

export interface ToolAuthorization {
  readonly id: string;
  readonly name: string;
  readonly arguments: ToolArguments;
  readonly effects: readonly ToolEffect[];
}

export type ToolRecord =
  | {
      readonly type: "tool_start";
      readonly callId: string;
      readonly name: string;
      readonly effects: readonly ToolEffect[];
    }
  | { readonly type: "tool_result"; readonly result: ToolResultMessage };

export interface ToolControls {
  authorize(
    call: ToolAuthorization,
    signal: AbortSignal,
  ): "allow" | "deny" | Promise<"allow" | "deny">;
  record(event: ToolRecord): void | Promise<void>;
}

type ToolRecordFailure = {
  readonly reason: "tool_start_record_failed" | "tool_result_record_failed";
};

function limitToolOutput(
  result: ToolResultMessage,
  maxBytes: number,
): ToolResultMessage {
  // One extra UTF-16 code unit is enough to detect overflow, even for ASCII.
  const prefix = result.text.slice(0, maxBytes + 1);
  const bytes = new TextEncoder().encode(prefix);
  if (bytes.length <= maxBytes) {
    return result;
  }
  return {
    ...result,
    text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      bytes.subarray(0, maxBytes),
      { stream: true },
    ),
    truncated: true,
  };
}

export class ToolRegistry {
  readonly #definitions: readonly ToolDefinition[];
  readonly #controls: ToolControls;
  readonly #entries = new Map<
    string,
    {
      readonly validate: ValidateFunction<ToolArguments>;
      readonly effects: readonly ToolEffect[];
      readonly handler: ToolRegistration["handler"];
    }
  >();

  constructor(
    registrations: readonly ToolRegistration[],
    controls: ToolControls,
  ) {
    this.#controls = controls;
    const validator = new Ajv({ strict: true, ownProperties: true });
    const definitions: ToolDefinition[] = [];
    for (const {
      name,
      description,
      inputSchema,
      effects,
      handler,
    } of registrations) {
      if (name.trim() === "" || this.#entries.has(name)) {
        throw new Error("Tool names must be nonempty and unique.");
      }
      if (inputSchema.nullable === true || inputSchema.$async === true) {
        throw new Error("Tools require a synchronous, non-null object schema.");
      }

      const schema = structuredClone(inputSchema);
      const validate = validator.compile<ToolArguments>(schema);
      this.#entries.set(name, {
        validate,
        effects: Object.freeze([...effects]),
        handler,
      });
      definitions.push({ name, description, inputSchema: schema });
    }
    this.#definitions = definitions;
  }

  /** Each consumer gets its own copy of the schemas used for validation. */
  get definitions(): readonly ToolDefinition[] {
    return structuredClone(this.#definitions);
  }

  /** Reject an invalid byte limit before authorization. Record the bounded result before returning it. */
  async execute(
    call: ToolCall,
    signal: AbortSignal,
    maxOutputBytes: number,
  ): Promise<ToolResultMessage | ToolRecordFailure> {
    if (!isNonnegativeSafeInteger(maxOutputBytes)) {
      throw new RangeError(
        "The tool output byte limit must be a nonnegative safe integer.",
      );
    }
    const outcome = await this.#execute(call, signal);
    if ("reason" in outcome) {
      return outcome;
    }

    const result = limitToolOutput(outcome, maxOutputBytes);
    try {
      await this.#controls.record({ type: "tool_result", result });
    } catch {
      return { reason: "tool_result_record_failed" };
    }
    return result;
  }

  async #execute(
    call: ToolCall,
    signal: AbortSignal,
  ): Promise<ToolResultMessage | ToolRecordFailure> {
    const result = { role: "tool", callId: call.id, name: call.name } as const;
    const interrupted = {
      ...result,
      text: "Tool execution cancelled before it started.",
      isError: true,
    };
    if (signal.aborted) {
      return interrupted;
    }

    const entry = this.#entries.get(call.name);
    if (!entry) {
      return { ...result, text: "Unknown tool.", isError: true };
    }
    if (!entry.validate(call.arguments)) {
      return { ...result, text: "Invalid tool arguments.", isError: true };
    }

    let args: ToolArguments;
    try {
      args = structuredClone(call.arguments);
      const decision = await awaitWithAbort(
        this.#controls.authorize(
          {
            id: result.callId,
            name: result.name,
            effects: entry.effects,
            arguments: structuredClone(args),
          },
          signal,
        ),
        signal,
      );
      if (decision !== "allow") {
        return { ...result, text: "Tool permission denied.", isError: true };
      }
    } catch {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- awaitWithAbort throws on abort; .aborted can be true in this catch
      if (signal.aborted) {
        return interrupted;
      }
      return {
        ...result,
        text: "Tool permission check failed.",
        isError: true,
      };
    }

    try {
      await awaitWithAbort(
        this.#controls.record({
          type: "tool_start",
          callId: result.callId,
          name: result.name,
          effects: entry.effects,
        }),
        signal,
      );
    } catch {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- awaitWithAbort throws on abort; .aborted can be true in this catch
      if (signal.aborted) {
        return interrupted;
      }
      return { reason: "tool_start_record_failed" };
    }

    try {
      const text: unknown = await entry.handler(args, signal);
      if (typeof text === "string") {
        return { ...result, text, isError: false };
      }
    } catch {
      // Handler exceptions and invalid results can contain private data.
    }
    return {
      ...result,
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- handler may abort the signal during execution
      text: signal.aborted
        ? "Tool execution interrupted."
        : "Tool execution failed.",
      isError: true,
    };
  }
}
