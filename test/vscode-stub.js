// Just enough of the vscode API for unit-testing modules that read configuration.
module.exports = { workspace: { getConfiguration: () => ({ get: () => undefined }) } };
