# Development and extraction boundaries

Experiment Explorer is a dependency-free workspace extension. Its public project includes synthetic fixtures; it does not require a particular research repository or a cluster account.

## Local development

Install Python 3.9+, Node.js, and VS Code 1.85+. Node is needed for the JavaScript checks; the installed extension uses VS Code's bundled Node runtime. No Python packages or npm dependencies are required.

From the project root:

```bash
python3 scripts/check.py
python3 build_vsix.py
code --extensionDevelopmentPath=.
```

Open `examples/demo` in the Extension Development Host, trust that synthetic workspace, and select the Experiments activity-bar icon. For Remote SSH, Python and the workspace extension run on the remote host.

To inspect the scanner directly without VS Code:

```bash
python3 -I -B scanner.py --root examples/demo
```

The command emits a JSON snapshot to stdout. It never imports or executes the demo's experiment modules.

## Architecture

| Component | Responsibility |
| --- | --- |
| `extension.js` | VS Code views, commands, workspace selection, scan process lifecycle, source navigation and persisted organization state |
| `scanner.py` | Bounded launcher discovery, shell parsing, Python-entry resolution, grouping and artifact evidence |
| `workflow_trace.py` | Bounded static operation and dependency evidence for the workflow visualization |
| `python_outputs.py` | Supported Python defaults and writer-expression candidates for output destinations |
| `media/` | Local webview rendering and pure models for filtering, ordering, visibility, organization, outputs and source relationships |
| `launcher.js`, `authoring.js` | Draft construction and separately reviewed launcher writes |
| `brief.js` | A bounded Markdown summary opened as an unsaved editor document |
| `build_vsix.py` | Explicit package allowlist; no research files or build-time downloads |

The extension starts the bundled scanner with Python isolated mode, a selected workspace root and `shell: false`. It loads only bundled helper modules, parses project Python with `ast`, and sends the resulting snapshot to local webviews. Scanning does not require the experiment's installed dependencies.

The webview shows source facts, source-provided descriptions and inferred descriptions separately. Keep those distinctions in future changes. In particular, a connected static graph is not proof of conceptual stages, execution order or completed work.

## Discovery and grouping

Discovery recognizes `.sh` files containing SBATCH directives. It skips symlinks and hidden directories, and excludes common dependency, dataset and result directories from launcher discovery. Source references and artifact sampling have separate bounds.

Grouping uses a resolved canonical Python entry file, including script and module invocation forms where resolvable. Launchers from several folders can therefore share one group. A launcher invoking several entry points may appear in several relevant groups. Unresolved launchers retain their identity instead of being merged by filename similarity.

Removed entry points retain their declarations and are marked obsolete. They are archived by default; an explicit user restore is retained. Do not substitute a similarly named script or inspect bytecode to invent the missing implementation.

The parser handles simple assignments, variable expansions, arrays and supported static shell delegation. It does not evaluate shell. Command substitution, runtime environment overrides, complex loops, conditionals and forwarded wrapper arguments can remain uncertain. Observed source occurrences are not runtime iteration counts.

Trailing background operators and redirections are excluded from Python arguments. Extraction currently stops at the first unquoted redirection or control operator within a command segment; redirections before or between command arguments can leave later arguments or the entry point unresolved. Open the original launcher when this warning appears.

## Default bounds

These are scanner defaults rather than promises that all work within each limit will be discovered. Global deadlines can end a scan earlier. Warnings and explicit truncation notes must remain visible.

| Work | Default limit |
| --- | --- |
| Launcher discovery | 500 shell files; 6,000 directory entries; depth 5; approximately 3 seconds |
| Individual source read | 1,000,000 bytes |
| Python navigation | 80 modules; 450 calls; call depth 5 |
| Static shell delegation | depth 4; 80 files; 450 commands; 16,384 bytes of environment text |
| Artifact sampling | 3,500 entries; 900 files; 250 directories; depth 7; approximately 4 seconds |
| Generated-output directory verification | 600 unique path metadata checks, shared across launchers, within the artifact time budget |
| Each artifact root | 100 files and 600 entries |
| Artifact content read | 512,000 bytes |
| Overall scanner budget | approximately 25 seconds |
| Host process guard | 45 seconds; 24 MB output buffer |
| Text opened by navigation | 2 MB; reveal-in-Explorer can locate larger indexed logs |

Directory discovery does not descend into datasets or large output trees to find launchers. Artifact sampling prioritizes supported declared destinations and remains bounded. Focusing a run can prioritize its artifact roots without making the index exhaustive. Destinations outside the selected repository remain declarations rather than unrestricted navigation targets.

Python navigation follows supported project imports and named calls. Dynamic imports, registries, callbacks, object dispatch, re-exports, aliases and local shadowing can obscure targets. Branches can be candidates rather than executed paths. External library calls stop at the project call site.

Output fallback inspects supported defaults and writer expressions when a launcher has no generated-output argument. Dynamic paths, environment-derived roots, unusual APIs and conditional writes can remain unresolved. A supported default is still a candidate because runtime configuration may override it.

## Evidence, metadata and freshness

Keep generated output folders distinct from scheduler log folders. A declared destination is an intention, not proof that its contents belong to a particular launch. Preserve stronger explicit-reference evidence where present and label template/containment/name-based candidates as possible matches. Do not fabricate job IDs or completion states.

`run.outputs` preserves static destination declarations. `run.result_folders` contains only directories verified inside the repository, with `exists: true` and a matching directory source. Verification is cached across launchers and does not walk a destination tree. Missing, unresolved, external and unchecked paths do not become output-folder cards, graph nodes or brief entries. Reaching a bound can omit a real folder; retain the scan warning and source declaration. Folder shortcuts recheck existence, type and containment when clicked.

Detail disclosures use native keyboard-accessible controls. Open/closed choices are scoped to the repository and selected experiment or launcher, retained through parameter changes and webview restoration. Keep primary section headers and expand/collapse-all controls consistent when adding detail content.

The scan snapshot lives in memory and is replaced by a rescan. Names, descriptions, tags, collections, pins and visibility choices are saved through VS Code workspace state with repository-specific keys. Organization actions do not move files. The extension adds no network communication or telemetry.

Current experiments uses the newest member `.sh` modification time sampled at scan time. Its rolling seven-day window automatically expires cached entries; rescanning is required to pick up new filesystem dates. Future and unknown dates are excluded. Source edit time is not job activity, output freshness or completion time.

Related-editor highlights can match exact launcher/entry relationships and candidate project-source or output-folder relationships. Folder/custom-editor tabs need a resource URI exposed by their viewer. Opaque webviews cannot reliably identify their folder automatically; use the explicit highlight command when a resource is available. Shared sources and destinations may match several experiments.

## Launcher authoring

Authoring is separate from scanning. A draft is tied to a specific repository, group, original invocation and source content. Users review a complete preview or diff before copying, saving or applying it. Existing-file writes reject stale drafts, changed source, unsaved buffers, unsupported replacements and paths outside the repository. Supported writes affect `.sh` files only.

Preserve ordered tokens, repeated options, positional arguments and the difference between omission and an explicit value. Independent observed values do not define a scientifically valid Cartesian sweep. New parameter combinations must not acquire existing logs, outputs or resource settings without evidence.

No code path may submit a job, run the preview, execute training, move results or modify Python experiment code. Adding execution support would be a separate product decision, not an implied extension of draft editing.

## Verification and release

CI and release jobs explicitly use `ubuntu-24.04`. Python setup downloads are specific to the runner OS, and the Python 3.9 compatibility job has no Ubuntu 26.04 build. Keep the runner pinned; before changing it, check every Python matrix version in the [official Python build manifest](https://raw.githubusercontent.com/actions/python-versions/main/versions-manifest.json). The extension's Python 3.9+ requirement is unchanged.

`python3 scripts/check.py` runs portable Python and JavaScript checks and validates package contents. Host/webview tests use VS Code and DOM stubs; they verify behavior but do not replace visual testing in a real editor. Keep all tests independent of a contributor's project directories and cluster environment.

Before a release, manually check the demo in a trusted local workspace and a Remote SSH workspace where available: first scan, sidebar/search, grouped details, source opening, outputs/logs, pan/zoom, metadata persistence and a reviewed launcher draft. Check an unrelated real repository before broadening platform claims. Linux is the initial target; Windows and macOS remain unvalidated.

The VSIX build uses an explicit allowlist. Review its contents and verify that it includes the license/notices and excludes development fixtures, private paths, datasets, logs, results and credentials. Check README links, changelog and package version together. Build artifacts should be attached to GitHub Releases rather than committed as source.

GitHub distribution and Visual Studio Marketplace distribution are separate. The retained `local-research` publisher identifies the sideloaded VSIX; this repository does not claim ownership of a Marketplace publisher. Marketplace publication requires a real publisher identity and its own review of packaging and metadata.

## Reporting and contributing

Prefer a small synthetic reproduction over a private repository. For an extraction issue, include the shell declaration, minimal entry script and observed warning; describe which statements are facts and which are expected inference. For a UI issue, include the extension/VS Code versions and local versus Remote SSH context. Review screenshots, briefs and scan JSON for private paths and arguments before sharing them.

Use the existing pure-model tests where possible and add integration coverage when a change crosses the host/webview boundary. Keep scanning bounded, avoid project execution, and maintain explicit evidence for source and result associations.
