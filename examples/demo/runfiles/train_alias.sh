#!/bin/bash
# Synthetic fixture: same entry point, another parameter combination.
#SBATCH --job-name=demo-alias
#SBATCH --cpus-per-task=1
#SBATCH --output=logs/alias-%j.out
#SBATCH --error=logs/alias-%j.err
srun python -m demo_project.experiment --dataset tiny_b --model directed --alpha 0.75 --output-dir results/shared
