"""Tiny toy operations; no external datasets, dependencies or expensive work."""
import json
from pathlib import Path


def load_dataset(dataset):
    """Load one of two in-memory toy graphs."""
    edges = [(0, 1), (1, 2)] if dataset == "tiny_a" else [(0, 2), (2, 1)]
    return {"dataset": dataset, "edges": edges}


def add_reverse_edges(graph, alpha):
    """Add reverse edges when the toy direction parameter is positive."""
    edges = graph["edges"]
    return dict(graph, edges=edges + [(b, a) for a, b in edges] if alpha > 0 else edges)


def train_model(graph, model_name, normalize):
    """Create a toy model summary for a direction variant; no real training."""
    return {"name": model_name, "edge_count": len(graph["edges"]), "normalized": normalize}


def evaluate(model, graph):
    """Evaluate the toy edge count; this is not a scientific quality metric."""
    return {"synthetic": True, "dataset": graph["dataset"], "toy_edge_count": model["edge_count"]}


def write_outputs(output_dir, metrics):
    """Write a JSON summary and a small SVG in the generated-output folder."""
    destination = Path(output_dir)
    destination.mkdir(parents=True, exist_ok=True)
    with (destination / "summary.json").open("w") as stream:
        json.dump(metrics, stream)
    (destination / "plot.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="60">'
        '<text x="8" y="32">Synthetic toy output</text></svg>'
    )
