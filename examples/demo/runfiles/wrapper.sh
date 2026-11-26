#!/bin/bash
# Synthetic fixture: static bash delegation joins the same experiment.
#SBATCH --job-name=demo-wrapper
#SBATCH --cpus-per-task=2
#SBATCH --output=logs/wrapper-%j.out
#SBATCH --error=logs/wrapper-%j.err
bash runfiles/variants/tiny_a.sh
