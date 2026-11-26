"""Compare toy graph-direction models and write a report and plot.

This small example exists for static navigation. Nothing in the extension runs it.
"""
import argparse
from demo_project.operations import load_dataset, add_reverse_edges, train_model, evaluate, write_outputs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", default="tiny_a")
    parser.add_argument("--model", default="directed")
    parser.add_argument("--alpha", type=float, default=0.5)
    parser.add_argument("--normalize", action="store_true")
    parser.add_argument("--output-dir", default="results/demo-default")
    args = parser.parse_args()

    graph = load_dataset(args.dataset)
    graph = add_reverse_edges(graph, args.alpha)
    model = train_model(graph, args.model, args.normalize)
    metrics = evaluate(model, graph)
    write_outputs(args.output_dir, metrics)


if __name__ == "__main__":
    main()
