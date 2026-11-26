#!/bin/bash
# Synthetic fixture: never submitted by the extension or tests.
#SBATCH --job-name=demo-tiny-a
#SBATCH --cpus-per-task=2
#SBATCH --mem=1G
#SBATCH --time=00:05:00
#SBATCH --output=logs/tiny-a-%j.out
#SBATCH --error=logs/tiny-a-%j.err
DATASET=tiny_a
OUTPUT=results/tiny-a
COMMON=(--dataset "$DATASET" --normalize --output-dir "$OUTPUT")
srun python -m demo_project.experiment "${COMMON[@]}" --model directed --alpha 0.5
srun python -m demo_project.experiment "${COMMON[@]}" --model baseline --alpha 0.0
