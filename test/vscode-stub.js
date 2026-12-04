// Just enough of the vscode API for unit-testing modules outside VS Code.
class Uri {
  constructor(fsPath) { this.fsPath = fsPath; this.scheme = "file"; this.path = fsPath; }
  static file(p) { return new Uri(p); }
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
