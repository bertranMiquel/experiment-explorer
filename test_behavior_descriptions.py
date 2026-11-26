"""Generated descriptions cite static behavior documentation or call evidence."""
from pathlib import Path
import tempfile
import unittest

from scanner import CodeIndex, Limits, purpose_documentation


class BehaviorDescriptions(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def summary(self, source):
        (self.root / 'entry.py').write_text(source)
        _, code = CodeIndex(self.root, Limits()).trace({'path': 'entry.py', 'line': 1})
        return code['summary']

    def test_module_purpose_is_documentation_with_exact_location_and_no_execution(self):
        summary = self.summary('''#!/usr/bin/env python3
"""Compare layer geometry with oversmoothing measurements.

Inputs: a very large collection of datasets, seeds and paths.
"""
raise RuntimeError("must never execute")
''')
        self.assertEqual(summary['text'], 'Compare layer geometry with oversmoothing measurements.')
        self.assertEqual(summary['basis'], 'source documentation')
        self.assertEqual(summary['source'], {'path': 'entry.py', 'line': 2})
        self.assertNotIn('datasets', summary['text'])

    def test_license_paragraph_is_skipped_and_purpose_is_short(self):
        summary = self.summary('''"""Copyright 2026 Example Authors. All rights reserved.

Train graph models and evaluate their predictions. Save diagnostic plots.
This third sentence lists arguments and datasets.
"""
''')
        self.assertEqual(summary['basis'], 'source documentation')
        self.assertEqual(summary['text'], 'Train graph models and evaluate their predictions. Save diagnostic plots.')

    def test_main_docstring_describes_behavior_before_cli_metadata(self):
        summary = self.summary('''"""Command-line arguments."""
def main():
    """Construct reciprocal graph variants and compare trained models."""
    pass
main()
''')
        self.assertEqual(summary['basis'], 'source documentation')
        self.assertIn('reciprocal graph variants', summary['text'])
        self.assertEqual(summary['source']['line'], 3)

    def test_literal_argument_parser_purpose_and_alias_are_accepted(self):
        summary = self.summary('''from argparse import ArgumentParser as Parser
p = Parser(description="Measure how graph rewiring changes node embedding geometry.")
''')
        self.assertEqual(summary['text'], 'Measure how graph rewiring changes node embedding geometry.')
        self.assertEqual(summary['basis'], 'source documentation')
        self.assertEqual(summary['source']['line'], 2)

    def test_dynamic_argument_parser_description_and_unused_constants_are_not_evaluated(self):
        summary = self.summary('''import argparse
DESCRIPTION = "Discover a revolutionary scientific effect."
parser = argparse.ArgumentParser(description=make_description())
train_model()
evaluate()
save_results()
''')
        self.assertEqual(summary['basis'], 'inferred')
        self.assertIn('fitting or tuning models', summary['text'])
        self.assertIn('evaluating model predictions', summary['text'])
        self.assertIn('writing results', summary['text'])
        self.assertNotIn('revolutionary', summary['text'])
        self.assertEqual(summary['evidence'][0]['source']['line'], 4)

    def test_argument_inventory_does_not_replace_a_behavior_description(self):
        summary = self.summary('''"""Inputs: cora, pubmed, seed 7, results/my-output.

Usage: python script.py --dataset cora --seed 7
"""
get_dataset()
rewire_graph()
train_model()
''')
        self.assertEqual(summary['basis'], 'inferred')
        self.assertIn('transforming graph structure', summary['text'])
        self.assertNotIn('cora', summary['text'])
        self.assertNotIn('results/', summary['text'])
        self.assertNotIn('then', summary['text'])

    def test_documentation_is_bounded_and_generic_license_text_is_rejected(self):
        self.assertIsNone(purpose_documentation('Licensed under the MIT license.'))
        self.assertIsNone(purpose_documentation('Main entry point.'))
        self.assertEqual(purpose_documentation('Train a GCN.'), 'Train a GCN.')
        self.assertLessEqual(len(purpose_documentation('Analyze graph structures ' * 200)), 400)

    def test_absent_call_evidence_does_not_invent_a_scientific_purpose(self):
        summary = self.summary('import os\nvalue = 42\n')
        self.assertEqual(summary['basis'], 'inferred')
        self.assertIn('did not establish enough behavior', summary['text'])
        self.assertEqual(summary['evidence'], [])

    def test_bidirectional_helper_is_behavior_even_without_a_broad_step_category(self):
        summary = self.summary('get_dataset()\nbidirectional(data)\ntrain_model()\n')
        self.assertEqual(summary['basis'], 'inferred')
        self.assertIn('transforming graph structure', summary['text'])
        self.assertEqual(summary['evidence'][1]['name'], 'bidirectional')


if __name__ == '__main__':
    unittest.main()
