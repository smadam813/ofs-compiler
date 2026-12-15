export type Severity = "error" | "warning";

export interface Diagnostic {
  severity: Severity;
  code: string;
  file: string;
  path?: string;
  message: string;
  specRef?: string;
}

interface Extra {
  path?: string;
  specRef?: string;
}

/** Diagnostic code -> section of the Open Factory Spec's SPEC.md, for every code whose rule names one. */
export const SPEC_REFS: Record<string, string> = {
  OFS001: "§2",
  OFS002: "§3",
  OFS003: "§3",
  OFS004: "§3",
  OFS005: "§1",
  OFS006: "§2",
  OFS020: "§4.1",
  OFS100: "§5.1",
  OFS101: "§5.1",
  OFS102: "§5.2",
  OFS103: "§5.2",
  OFS104: "§5.2",
  OFS105: "§5.2",
  OFS120: "§5.3",
  OFS121: "§5.3",
  OFS122: "§5.3",
  OFS123: "§5.3",
  OFS124: "§5.3",
  OFS125: "§5.3",
  OFS126: "§5.3",
  OFS127: "§5.3",
  OFS130: "§5.4",
  OFS131: "§5.4",
  OFS132: "§5.4",
  OFS140: "§5.6",
  OFS150: "§5.7",
  OFS151: "§5.7",
  OFS152: "§5.7",
  OFS153: "§5.7",
  OFS160: "§2",
  OFS161: "§5.8",
  OFS162: "§5.8",
  OFS163: "§5.8",
  OFS164: "§5.8",
  OFS170: "§4",
  OFS171: "§4",
};

/** Collects diagnostics from every stage; stages report here instead of throwing. */
export class Diagnostics {
  readonly items: Diagnostic[] = [];

  error(code: string, file: string, message: string, extra?: Extra): void {
    this.add("error", code, file, message, extra);
  }

  warn(code: string, file: string, message: string, extra?: Extra): void {
    this.add("warning", code, file, message, extra);
  }

  hasErrors(): boolean {
    return this.items.some((i) => i.severity === "error");
  }

  private add(severity: Severity, code: string, file: string, message: string, extra?: Extra): void {
    const diagnostic: Diagnostic = { severity, code, file, message };
    if (extra?.path !== undefined) diagnostic.path = extra.path;
    const specRef = extra?.specRef ?? SPEC_REFS[code];
    if (specRef !== undefined) diagnostic.specRef = specRef;
    this.items.push(diagnostic);
  }
}
