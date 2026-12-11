// Compress consecutive build progress while preserving other lines in order.
export function buildOutput(input: string): string {
  const output: string[] = [];
  let kind: "compiling" | "downloading" | undefined;
  let run: string[] = [];

  function flushRun(): void {
    if (run.length > 1) {
      output.push(`${kind === "compiling" ? "Compiled" : "Downloaded"} ${run.length} packages`);
    } else {
      output.push(...run);
    }
    run = [];
    kind = undefined;
  }

  for (const line of input.split("\n")) {
    const trimmed = line.trim();
    const nextKind = /^Compiling\s+\S+/i.test(trimmed)
      ? "compiling"
      : /^(?:Downloading\s+\S+|Fetching\s+)/i.test(trimmed)
      ? "downloading"
      : undefined;
    if (nextKind !== kind || !nextKind) flushRun();
    if (nextKind) {
      kind = nextKind;
      run.push(line);
    } else {
      output.push(line);
    }
  }
  flushRun();
  return output.join("\n") || input;
}

buildOutput.filterName = "build-output";
