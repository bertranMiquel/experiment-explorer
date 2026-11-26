# Synthetic Slurm/Python demo

Open **this folder** (`examples/demo`) as a VS Code folder, open the Experiments
activity-bar tab and choose **Rescan**. Install the extension VSIX first. Python
3.9 or later is sufficient for the scanner; Slurm and Python packages are not
required. The extension parses these sources without executing or importing them.

Five launchers demonstrate two experiment groups:

- `runfiles/variants/tiny_a.sh`, `tiny_b.sh`, `runfiles/train_alias.sh` and
  `runfiles/wrapper.sh` all target `demo_project/experiment.py`. They use different
  datasets/parameters, module and file invocation forms, and a literal shell
  delegation. Expand the shared experiment to inspect the original launchers.
- `runfiles/obsolete.sh` references a deliberately missing entry point. Its
  experiment starts in Archived and carries an obsolete-source warning.

The toy Python source describes loading a tiny graph, adding reverse edges,
creating a toy model, evaluating it and writing a JSON report and SVG. Workflow
blocks are static descriptions and source relationships; they do not prove
runtime order or a conceptual experiment pipeline. The toy model is educational,
not a scientific training implementation.

`results/` and `logs/` contain **handwritten synthetic fixtures**, not outputs of
a submitted job. The JSON report explicitly names a launcher to demonstrate
self-reported provenance. The SVG and sample Slurm filenames demonstrate
possible matches: folder membership and log-name templates alone do not prove
which job produced a file. `tiny_b.sh` omits an output argument so the extension
can show the Python default `results/demo-default`.

Try the coverage matrix (dataset × model), Generated outputs, Launchers and logs,
clickable source blocks, editable names/tags, Pin, and Archive. Current uses
launcher modification times; freshly copied files appear there for seven days.
Rescan updates timestamps. Renaming or archiving in the extension changes only
its saved organization metadata. No job is submitted by browsing the demo.

From the extension repository root, a CLI-only check is:

```sh
python3 -I -B scanner.py --root examples/demo
```
