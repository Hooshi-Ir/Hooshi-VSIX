// Accumulates streamed OpenAI-style `delta.tool_calls` fragments into complete calls. Pure, unit-tested.

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

export class ToolCallAccumulator {
  private readonly calls = new Map<number, ToolCall>();

  add(deltas: ToolCallDelta[] | undefined): void {
    if (!deltas) return;
    for (const d of deltas) {
      // some providers omit `index` when they only ever send one call per chunk
      const index = typeof d.index === "number" ? d.index : d.id ? this.indexOfId(d.id) : Math.max(0, this.calls.size - 1);
      let c = this.calls.get(index);
      if (!c) {
        c = { id: "", type: "function", function: { name: "", arguments: "" } };
        this.calls.set(index, c);
      }
      if (d.id) c.id = d.id;
      // OpenAI sends the name once; some gateways repeat the full name in every chunk
      if (d.function?.name && c.function.name !== d.function.name) c.function.name += d.function.name;
      if (d.function?.arguments) c.function.arguments += d.function.arguments;
    }
  }

  private indexOfId(id: string): number {
    for (const [i, c] of this.calls) if (c.id === id) return i;
    return this.calls.size;
  }

  get size(): number {
    return this.calls.size;
  }

  /** Completed calls in index order; missing ids are synthesized, empty arguments become "{}". */
  result(): ToolCall[] {
    return [...this.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, c]) => c.function.name)
      .map(([i, c]) => ({ id: c.id || `call_${i}_${Date.now().toString(36)}`, type: "function", function: { name: c.function.name, arguments: c.function.arguments.trim() || "{}" } }));
  }
}

/** Parse tool arguments; returns an error string instead of throwing. */
export function parseArgs(raw: string): { args: Record<string, unknown>; error?: string } {
  try {
    const v = JSON.parse(raw || "{}") as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return { args: v as Record<string, unknown> };
    return { args: {}, error: "arguments must be a JSON object" };
  } catch (e) {
    return { args: {}, error: `invalid JSON arguments: ${(e as Error).message}` };
  }
}
