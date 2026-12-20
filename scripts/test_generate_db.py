import copy
import json
import os
import random
import subprocess
import tempfile
import unittest
from pathlib import Path

from generate_db import (
    LUA_MAX_EXACT_INTEGER,
    RECORD_FIELDS,
    ROOT,
    ROW_FIELDS,
    SOURCE_FIELDS,
    Catalogue,
    canonical,
    load_inputs,
    lua,
    read_json,
    render,
    render_locale,
    render_strings,
    verify,
)
from luaDoc_generateStr import extract_strings, merge_translation


class GeneratedDatabaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.catalogue, cls.records = load_inputs(ROOT / 'docs/data', ROOT / 'docs/reference-data/recipes.json')
        cls.command = [os.environ.get('LUA', str(ROOT / 'bin/lua'))]
        if os.environ.get('ESOUI'):
            cls.command += ['-s', os.environ['ESOUI']]

    def row(self, item=1, source=None, **fields):
        return {'id': item, 'source': source or {'type': 'drop'}, 'cost': [],
                'availability': {'version': 'HOMESTEAD'}, **fields}

    def roundtrip(self, records, catalogue=None):
        constants, database, projection = (catalogue or self.catalogue).build(records)
        with tempfile.TemporaryDirectory() as temp:
            for name, content in render(constants, database, self.catalogue.labels).items():
                (Path(temp) / name).write_text(content)
            verify(Path(temp), projection, self.command, constants)
        return constants, database, projection

    def test_full_catalogue(self):
        _, database, projection = self.roundtrip(self.records)
        expected = [{k: v for k, v in r.items() if k != 'notes'} for r in self.records]
        self.assertEqual(projection, sorted(expected, key=canonical))
        self.assertEqual(len(projection), len(self.records))
        self.assertEqual(database['blueprints'][225123], 224910)
        rumoured = {r.get('blueprint', r.get('id')) for r in self.records if r['source']['type'] == 'rumour'}
        self.assertTrue(rumoured)
        self.assertEqual(set(database['rumours']), rumoured)

    def test_runtime_currency_constants(self):
        result = subprocess.run([*self.command, str(ROOT / 'tests/generated_currencies.lua'), str(ROOT)],
                                text=True, capture_output=True, timeout=30, check=False)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_web_strings_hold_what_each_locale_file_defines(self):
        english = 'local strings = {\n  SI_FURC_A = "one^n,from", -- remark\n  SI_FURC_B = "two \\"x\\"",\n}\n'
        german = 'local strings = {\n  SI_FURC_A = "eins^m,von",\n}\n'
        self.assertEqual(json.loads(render_strings({'en': english, 'de': german})),
                         {'en': {'SI_FURC_A': 'one^n,from', 'SI_FURC_B': 'two "x"'}, 'de': {'SI_FURC_A': 'eins^m,von'}})
        with self.assertRaisesRegex(ValueError, 'SI_FURC_C'):
            render_strings({'en': english, 'de': 'SI_FURC_C = "drei",\n'})

    def test_missing_event_string_and_locale_tools(self):
        english = (ROOT / 'LibFurnitureCatalogue/locale/en.lua').read_text()
        # Reproduce the missing string fixed by 670d80d without editing the checkout.
        missing = ''.join(line for line in english.splitlines(keepends=True)
                          if 'SI_FURC_EVENT_HIGHSEAS =' not in line)
        label = lua(next(e['name'] for e in self.catalogue.enums['events'] if e['symbol'] == 'HIGHSEAS'))
        result = render_locale(self.catalogue.enums, missing)
        self.assertIn(f'  SI_FURC_EVENT_HIGHSEAS = {label},\n', result)
        self.assertEqual(render_locale(self.catalogue.enums, result), result)
        self.assertEqual(render_locale(self.catalogue.enums, english), english)
        strings = extract_strings(result.splitlines())
        self.assertEqual(strings['SI_FURC_EVENT_HIGHSEAS'], label)
        self.assertEqual(merge_translation({}, strings)[2]['SI_FURC_EVENT_HIGHSEAS'], label)
        enums = {'events': [{'si': 'SI_FURC_TEST', 'name': 'A "quoted" \\ name\nline'},
                            {'si': 'SI_GAME_OWNED'}]}
        result = render_locale(enums, missing)
        self.assertNotIn('SI_GAME_OWNED =', result)
        self.assertIn('SI_FURC_TEST', extract_strings(result.splitlines()))
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'locale.lua'
            output = Path(temp) / 'registered.txt'
            path.write_text('LibFurnitureCatalogue = { Internal = { RegisterStrings = function(strings) '
                            'local f = assert(io.open(arg[1], "w")); '
                            'f:write(strings.SI_FURC_TEST); f:close() end } }\n' + result)
            loaded = subprocess.run([*self.command, str(path), str(output)],
                                    text=True, capture_output=True, timeout=30)
            self.assertEqual(loaded.returncode, 0, loaded.stderr)
            self.assertEqual(output.read_text(), enums['events'][0]['name'])
        with self.assertRaisesRegex(ValueError, 'missing English name'):
            render_locale({'events': [{'si': 'SI_FURC_TEST'}]}, english)

    def test_added_vocabulary_entry_and_declared_mapping(self):
        enums = copy.deepcopy(self.catalogue.enums)
        enums['test_vendors'] = copy.deepcopy(enums['vendors']) + [{'symbol': 'NEW_VENDOR', 'si': 'SI_NEW_VENDOR'}]
        enums['source_field_vocabularies']['vendor'] = 'test_vendors'
        catalogue = Catalogue(enums, self.catalogue.recipes)
        constants, _, _ = self.roundtrip([
            self.row(source={'type': 'vendor', 'vendor': 'NEW_VENDOR', 'subtype': 'other'})
        ], catalogue)
        self.assertEqual(constants['metadata']['test_vendors'][constants['ids']['test_vendors']['NEW_VENDOR']]['si'], 'SI_NEW_VENDOR')
        self.assertEqual(constants['sourceVocabularies']['vendor'], 'test_vendors')

    def test_drop_note_references(self):
        item = next(iter(self.catalogue.labels['items']))
        notes = [{'zone': 'DUNG_IA'}, {'npc': 'ENEMY_AUTOMATON'}, {'event': 'HIGHSEAS'}, {'item': item},
                 [{'craft': 'CLOTHING'}, {'craft': 'ALCHEMY'}]]
        self.roundtrip([self.row(source={'type': 'drop', 'note': note}) for note in notes])
        for note in [{}, [], [notes[0], notes[0]], {'item': -1}, {'zone': 'UNKNOWN_ZONE'},
                     {'craft': 'UNKNOWN_CRAFT'}, {'zone': 'DUNG_IA', 'item': item}, {'unknown': 1}]:
            with self.subTest(note=note), self.assertRaises(ValueError):
                self.catalogue.project(self.row(source={'type': 'drop', 'note': note}))
        for source in [{'type': 'crown_store'}, {'type': 'drop', 'npc_group': 'ENEMY_RND'}]:
            with self.assertRaises(ValueError):
                self.catalogue.project(self.row(source={**source, 'note': notes[0]}))

    def test_note_alternatives_follow_fc_renderers(self):
        note = [{'zone': 'DUNG_IA'}, {'event': 'HIGHSEAS'}]
        cost = [{'currency': 'GOLD', 'amount': 1}]
        self.roundtrip([
            self.row(source={'type': 'dungeon_drop', 'locations': [{'location': 'ALIKR'}], 'note': note}, cost=cost),
            self.row(source={'type': 'quest_reward', 'note': note}),
            self.row(source={'type': 'guild_gift', 'note': note}),
            self.row(source={'type': 'recipe', 'note': note}),
        ])
        for source in [{'type': 'recipe', 'event': 'HIGHSEAS'}, {'type': 'quest_reward', 'vendor': 'AF'},
                       {'type': 'drop', 'tome': 'TEST'}, {'type': 'quest_reward', 'quest': 0}]:
            with self.subTest(source=source), self.assertRaisesRegex(ValueError, 'note references'):
                self.catalogue.project(self.row(source={**source, 'note': note}))
        with self.assertRaisesRegex(ValueError, 'priced sources'):
            self.catalogue.project(self.row(source={'type': 'guild_gift', 'note': note}, cost=cost))

    def test_every_field_and_string_escaping(self):
        source = {
            'type': 'vendor', 'vendor': 'AF', 'subtype': 'achievement',
            'locations': [{'location': 'ALIKR', 'place': 'ANY', 'note': 'inside'}, {'place': 'ANY'}],
            'achievement': 0, 'quest': 0, 'skill_line': 'MAGES', 'skill_rank': 2,
            'note': 'Ä漢字 "quote" \\ \n\r\t\x00123', 'part_of': 2, 'event': 'ANNIVERSARY',
            'container': 'BOONBOX', 'collectible': 3, 'crate': 'UNKNOWN',
            'packs': ['ALCHEMIST', 'AMBITIONS'], 'bundle': 'DWEMER',
            'npc_class': 'CLASS_ALCHEMIST', 'npc_group': 'ENEMY_RND',
            'leads': False, 'houses': [], 'companion': 'EMBER',
        }
        rows = [self.row(source=source, cost=[{'currency': 'GOLD', 'amount': 42}, {'currency': 'AP', 'amount': 8}],
                         availability={'version': 'HOMESTEAD', 'last_seen': '2024-02-29'}, rarity='rare',
                         notes='exclude me'),
                self.row(item=2, container='books')]
        self.roundtrip(rows)

    def test_per_record_versions_prices_and_blueprints(self):
        rows = [self.row(114327, {'type': 'recipe'}, blueprint=118991),
                self.row(114327, {'type': 'luxury', 'vendor': 'LUXF'},
                         availability={'version': 'TIDES', 'last_seen': '2026-09-18'},
                         cost=[{'currency': 'GOLD', 'amount': 20000}])]
        constants, database, _ = self.roundtrip(rows)
        row = database['items'][114327]
        ids = constants['ids']
        types, versions = ids['source_types'], ids['versions']
        summary = dict(zip(ROW_FIELDS, row))
        self.assertEqual(summary['sources'], 2**(types['recipe'] - 1) + 2**(types['luxury'] - 1))
        self.assertEqual(summary['version'], versions['HOMESTEAD'])
        self.assertEqual(summary['blueprint'], 118991)

        records = row[len(ROW_FIELDS):]
        version = RECORD_FIELDS.index('version')
        blueprint = RECORD_FIELDS.index('blueprint')
        source_type = RECORD_FIELDS.index('type')
        self.assertCountEqual([r[version] for r in records], [versions['HOMESTEAD'], versions['TIDES']])
        self.assertEqual(sum(r[blueprint] is not None for r in records), 1)
        luxury = next(r for r in records if r[source_type] == types['luxury'])
        self.assertEqual(dict(zip(RECORD_FIELDS, luxury)), {
            'type': types['luxury'], 'version': versions['TIDES'], 'cost': [[ids['currencies']['GOLD'], 20000]],
            'last_seen': '2026-09-18', 'rarity': None, 'container': None, 'blueprint': None,
        })
        vendor = len(RECORD_FIELDS) + SOURCE_FIELDS.index('vendor')
        self.assertEqual(luxury[vendor], ids['vendors']['LUXF'])

    def test_unknown_version_is_not_the_oldest(self):
        versions = self.catalogue.ids['versions']
        unknown = {'version': 'NONE'}
        rows = [self.row(114327, {'type': 'recipe'}, blueprint=118991, availability=unknown),
                self.row(114327, {'type': 'luxury', 'vendor': 'LUXF'}, availability={'version': 'TIDES'}),
                self.row(114328, availability=unknown)]
        _, database, _ = self.roundtrip(rows)
        version = ROW_FIELDS.index('version')
        self.assertEqual(database['items'][114327][version], versions['TIDES'])
        self.assertEqual(database['items'][114328][version], versions['NONE'])

    def test_same_source_multiple_offers(self):
        a = self.row(source={'type': 'crown_store', 'packs': ['ALCHEMIST']})
        b = self.row(source={'type': 'crown_store', 'packs': ['AMBITIONS']})
        constants, db, result = self.roundtrip([a, b])
        self.assertEqual(len(result), 2)
        self.assertEqual(db['items'][a['id']][ROW_FIELDS.index('sources')], 2**(constants['ids']['source_types']['crown_store'] - 1))

    def test_blueprint_only_confirmed_is_resolved(self):
        row = self.row(source={'type': 'recipe'}, blueprint=118991)
        del row['id']
        _, _, result = self.roundtrip([row])
        self.assertEqual(result[0]['id'], 114327)

    def test_ignored_and_unresolved_rumour(self):
        rumour = self.row(source={'type': 'rumour'}, blueprint=9000001)
        del rumour['id']
        _, db, result = self.roundtrip([rumour, self.row(191611, {'type': 'ignored'})])
        self.assertEqual(db['blueprints'][9000001], 0)
        self.assertIn(rumour, result)

    def test_rumour_price_and_gate_stay_out_of_the_game_data(self):
        bare = self.row(9900201, {'type': 'rumour'}, cost=[])
        priced = self.row(9900201, {'type': 'rumour', 'achievement': 42}, cost=[{'currency': 'GOLD', 'amount': 500}])
        constants, db, _ = self.roundtrip([priced])
        self.assertEqual(render(constants, db, self.catalogue.labels), render(*self.catalogue.build([bare])[:2], self.catalogue.labels))

    def test_deterministic(self):
        first = render(*self.catalogue.build(self.records)[:2])
        shuffled = copy.deepcopy(self.records)
        random.Random(42).shuffle(shuffled)
        second = render(*self.catalogue.build(shuffled)[:2])
        self.assertEqual(first, second)

    def test_bad_inputs_fail(self):
        base = self.row()
        invalid = [dict(base, surprise=True), dict(base, id=True), dict(base, id=LUA_MAX_EXACT_INTEGER + 1),
                   dict(base, blueprint=9000000), dict(base, blueprint=118991),
                   dict(base, source={'type': '../bad'}), dict(base, source={'type': 'drop', 'typo': 1}),
                   dict(base, source={'type': 'vendor', 'vendor': 'AF'}),
                   dict(base, source={'type': 'drop', 'vendor': 'UNKNOWN_VENDOR'}),
                   dict(base, source={'type': 'drop', 'locations': [{'location': 'ALIKR', 'extra': 4}]}),
                   dict(base, source={'type': 'drop', 'locations': [{}]}),
                   dict(base, source={'type': 'drop', 'leads': 1}),
                   dict(base, cost=[{'currency': 'GOLD', 'amount': 1, 'extra': 0}]),
                   dict(base, cost=[{'currency': 'GOLD', 'amount': 0}]),
                   dict(base, cost=[{'currency': 'GOLD', 'amount': True}]),
                   dict(base, cost=[{'currency': 'GOLD', 'amount': 1}, {'currency': 'GOLD', 'amount': 2}]),
                   dict(base, source={'type': 'crown_store', 'packs': ['AZURA'], 'bundle': 'CHRYSAMERE'}),
                   dict(base, source={'type': 'crown_store', 'packs': ['AZURA']}, cost=[{'currency': 'CROWNS', 'amount': 4000}]),
                   dict(base, source={'type': 'crown_store', 'bundle': 'CHRYSAMERE'}, cost=[{'currency': 'CROWNS', 'amount': 1200}]),
                   dict(base, availability={'version': 'HOMESTEAD', 'extra': 1}),
                   dict(base, availability={'version': 'HOMESTEAD', 'last_seen': '2025-02-29'}),
                   dict(base, source={'type': 'rumour', 'note': 'would be lost'}),
                   dict(base, source={'type': 'rumour'}, rarity='rare'),
                   dict(base, container='crate')]
        for row in invalid:
            with self.subTest(row=row), self.assertRaises(ValueError):
                self.catalogue.build([row])

    def test_duplicate_and_dangling_records(self):
        for rows in ([self.row(), self.row()],
                     [self.row(source={'type': 'container', 'part_of': 99})],
                     [self.row(container='books', source={'type': 'container', 'part_of': 1})],
                     [self.row(), self.row(source={'type': 'rumour'})]):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                self.catalogue.build(rows)

    def test_duplicate_json_keys(self):
        with self.assertRaisesRegex(ValueError, 'duplicate JSON key'):
            read_json('{"id":1,"id":2}')

    def test_vocabulary_mismatch_refused_by_lua(self):
        constants, db, _ = self.catalogue.build([self.row()])
        with tempfile.TemporaryDirectory() as temp:
            for name, content in render(constants, db).items():
                (Path(temp) / name).write_text(content)
            path = Path(temp) / 'GeneratedConstants.lua'
            path.write_text(path.read_text().replace(constants['vocabulary'], 'wrong'))
            with self.assertRaisesRegex(ValueError, 'vocabulary mismatch'):
                verify(Path(temp), [], self.command, constants)

    def test_corrupt_record_is_caught(self):
        constants, db, projection = self.catalogue.build([self.row(cost=[{'currency': 'GOLD', 'amount': 42}])])
        record = db['items'][1][len(ROW_FIELDS)]
        cost = record[RECORD_FIELDS.index('cost')]
        currency, amount = cost[0]
        cost[0] = [currency, amount + 1]
        with tempfile.TemporaryDirectory() as temp:
            for name, content in render(constants, db).items():
                (Path(temp) / name).write_text(content)
            with self.assertRaisesRegex(ValueError, 'roundtrip differs'):
                verify(Path(temp), projection, self.command, constants)

    def test_runtime_enum_compatibility(self):
        constants, db, projection = self.catalogue.build(self.records)
        with tempfile.TemporaryDirectory() as temp:
            for name, content in render(constants, db).items():
                (Path(temp) / name).write_text(content)
            verify(Path(temp), projection, self.command, constants, check_runtime=True)

    def test_name_comments_cannot_break_out(self):
        records = [self.row(1)]
        constants, database, projection = self.catalogue.build(records)
        labels = {'items': {1: 'Chair\nerror("escaped")\r--'}, 'enums': {}}
        with tempfile.TemporaryDirectory() as temp:
            for name, content in render(constants, database, labels).items():
                (Path(temp) / name).write_text(content)
            self.assertIn('-- Chair error("escaped") --', (Path(temp) / 'GeneratedDatabase.lua').read_text())
            verify(Path(temp), projection, self.command, constants)

    def test_container_cycle(self):
        rows = [self.row(1, {'type': 'container', 'part_of': 2}, container='books'),
                self.row(2, {'type': 'container', 'part_of': 1}, container='books')]
        with self.assertRaisesRegex(ValueError, 'container cycle'):
            self.catalogue.build(rows)

    def test_discovered_items_and_blueprints_are_named_in_comments(self):
        labels = self.catalogue.labels['items']
        self.assertEqual(labels[122609], 'Blacksmithing Station (Shacklebreaker)')
        self.assertEqual(labels[132173], 'Blueprint: ' + labels[130326])

    def test_rumour_beside_confirmed_source_names_the_ids(self):
        with self.assertRaisesRegex(ValueError, r'rumour also has a confirmed source: id 1 / blueprint 9000001 '):
            self.catalogue.build([self.row(), self.row(source={'type': 'rumour'}, blueprint=9000001,
                                                       availability={'version': 'NONE'})])

    def test_ignored_with_acquisition_source(self):
        with self.assertRaisesRegex(ValueError, 'ignored item'):
            self.catalogue.build([self.row(), self.row(source={'type': 'ignored'})])

    def test_vocabulary_metadata_not_display_names(self):
        constants, _, _ = self.catalogue.build([self.row()])
        self.assertEqual(constants['metadata']['locations'][constants['ids']['locations']['ALIKR']], {'zone': 104})
        self.assertNotIn('name', constants['metadata']['vendors'][constants['ids']['vendors']['AF']])


if __name__ == '__main__':
    unittest.main()
