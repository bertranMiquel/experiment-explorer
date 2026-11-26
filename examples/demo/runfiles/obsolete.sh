#!/bin/bash
# Synthetic fixture: the declared Python module is deliberately absent.
#SBATCH --job-name=demo-obsolete
#SBATCH --output=logs/obsolete-%j.out
#SBATCH --error=logs/obsolete-%j.err
srun python -m demo_project.removed_experiment --dataset tiny_a
