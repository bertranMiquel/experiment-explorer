# Notices and inspiration

## Originating repository license

Experiment Explorer was developed as a separate tool within an MIT-licensed research repository. Its original root license contained the following notice, retained verbatim in this project's [LICENSE](LICENSE):

> Copyright (c) [2023] [Emanuele Rossi]

The additional 2026 notice covers Experiment Explorer contributions. Retaining the originating repository's notice preserves attribution; it does not assert that the named holder authored this extension. The public extension does not bundle that repository's experiment implementations, datasets or research results.

## Workflow and interface inspiration

The connected workflow visualization was inspired by [Horus](https://github.com/BSC-CNS-EAPM/horus). Experiment Explorer implements its own static-source navigation and does not claim compatibility with Horus or equivalence to a runtime workflow system.

Experiment organization, pinning, configuration comparison and handoff workflows also draw on familiar research-tool patterns, including [Weights & Biases](https://github.com/wandb/wandb), [DVC's VS Code extension](https://github.com/iterative/vscode-dvc) and [MLflow](https://github.com/mlflow/mlflow). These links acknowledge product ideas, not bundled integrations or endorsements.

The runtime uses the Python and Node.js standard libraries and VS Code's extension APIs. It has no bundled third-party npm or Python package dependencies. VS Code and Python are installed separately under their respective licenses.
