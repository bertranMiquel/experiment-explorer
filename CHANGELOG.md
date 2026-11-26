# Changelog

## 0.20.0 — Public beta

- Extract the extension into a standalone project with a synthetic Slurm/Python demo, portable validation and GitHub distribution instructions.
- Include license and attribution notices in the public package.
- Document supported environments, bounded extraction, local data handling and the difference between inferred navigation and runtime evidence.

This beta includes the local prototype's core features:

- Group launchers by resolved Python entry, including calls from different folders; retain each original launcher and observed parameter preset.
- Explore source operations through an interactive workflow view with evidence and source links.
- Navigate generated output folders separately from launchers, scheduler logs and declared log templates.
- Search and order experiments; organize them with display names, descriptions, tags, virtual collections, pins, archive and hide choices.
- Browse recently edited launchers in Current experiments and highlight experiments related to the active editor resource.
- Inspect static parameter coverage and create an unsaved Markdown experiment brief.
- Prepare launcher drafts from parameter controls or pasted commands, then explicitly review before saving or applying changes.

Earlier versions were repository-local prototypes. They are not separate public releases of this project.
