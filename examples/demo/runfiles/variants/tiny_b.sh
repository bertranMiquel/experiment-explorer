#!/bin/bash
# Synthetic fixture. The generated destination comes from the Python default.
#SBATCH --job-name=demo-tiny-b
#SBATCH --cpus-per-task=1
#SBATCH --mem=512M
#SBATCH --output=logs/tiny-b-%j.out
#SBATCH --error=logs/tiny-b-%j.err
DATASET=tiny_b
srun python demo_project/experiment.py --dataset "$DATASET" --model directed --alpha 0.25 --normalize
srun python demo_project/experiment.py --dataset "$DATASET" --model baseline --alpha 0.0
