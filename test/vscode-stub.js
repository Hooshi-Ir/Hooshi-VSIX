// Just enough of the vscode API for unit-testing modules outside VS Code.
class Uri {
  constructor(fsPath, scheme = "file") { this.fsPath = fsPath; this.scheme = scheme; this.path = fsPath; }
  static file(p) { return new Uri(p, "file"); }
  static parse(s) {
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]+):(?:\/\/[^/]*)?(.*)$/.exec(s);
    return m ? new Uri(m[2], m[1].toLowerCase()) : new Uri(s, "file");
  }
  toString() { return this.scheme === "file" ? `file://${this.path}` : `${this.scheme}:${this.path}`; }
}
module.exports = {
  Uri,
  RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  workspace: {
    getConfiguration: () => ({ get: () => undefined }),
    textDocuments: [],
    findFiles: async () => [],
    asRelativePath: (u) => (typeof u === "string" ? u : u.fsPath),
  },
  languages: { getDiagnostics: () => [] },
};
