/**
 * Local harness for the godot-docs DSH plugin.
 *
 * Boots the plugin with a stub DSH context (tools registry, system prompt,
 * logger) and exercises every tool against the documentation tree the package
 * SHIPS (`../docs`). All fixtures live in the OS temp directory, so nothing here
 * reads or writes a user project.
 *
 * Usage:
 *   node test/run.mjs [--quiet]
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as godotDocs from '../plugin/godot-docs.mjs'
import { findProjectRoot } from '../plugin/project-source.mjs'

const { apply: applyPlugin, name: pluginName } = godotDocs

const args = process.argv.slice(2)
const quiet = args.includes('--quiet')

/**
 * The docs tree under test is the one the package ships. The harness accepts no
 * docs-root argument on purpose: the plugin has no such thing to configure, and
 * a test that took one would hide a regression back to local paths.
 */
const docsRoot = fileURLToPath(new URL('../docs', import.meta.url))

const TOOLS = [
  'godot_docs_search', 'godot_docs_get', 'godot_docs_class', 'godot_docs_member',
  'godot_docs_find_member', 'godot_docs_project_settings', 'godot_docs_code',
  'godot_docs_status', 'godot_docs_conventions',
  'godot_docs_project_search', 'godot_docs_api_check',
]

let checks = 0
let failures = 0
function check(label, fn) {
  checks++
  try {
    const out = fn()
    if (out !== undefined && out !== true) throw new Error('check returned ' + JSON.stringify(out))
    if (!quiet) console.log('  ok   ' + label)
  } catch (e) {
    failures++
    console.log('  FAIL ' + label + '\n       ' + ((e && e.message) || e))
  }
}

/**
 * `check` for a body that awaits. The assertion failures are the same; only the
 * timing differs, so the promise is settled before its result is judged.
 */
async function checkAsync(label, fn) {
  let out
  try {
    out = await fn()
  } catch (e) {
    failures++
    console.log('  FAIL ' + label + '\n       ' + ((e && e.message) || e))
    return
  }
  check(label, () => out)
}

// ── fixture project (temp only) ─────────────────────────────────────────────
function buildFixture() {
  const root = join(tmpdir(), 'godot-docs-harness-fixture')
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'scenes'), { recursive: true })
  mkdirSync(join(root, 'scripts'), { recursive: true })
  const write = (rel, lines) => writeFileSync(join(root, rel), lines.join('\n'))

  write('project.godot', [
    'config_version=5',
    '',
    '[application]',
    'config/name="Fixture"',
    'run/main_scene="res://scenes/main.tscn"',
    'config/features=PackedStringArray("4.7")',
    '',
    '[autoload]',
    'GameState="*res://scripts/game_state.gd"',
    '',
    '[input]',
    'jump={',
    '"deadzone": 0.5',
    '}',
    '',
    '[physics]',
    '2d/default_gravity=980.0',
    '2d/gravity_default=980.0',
    '',
    '[rendering]',
    'renderer/rendering_method="mobile"',
    'renderer/nonexistent_option=true',
    '',
  ])
  // Base + subclass script: the scene below sets properties from both.
  write('scripts/entity.gd', [
    'class_name Entity',
    'extends CharacterBody2D',
    '',
    '@export var max_health: int = 1',
    '@export var body_radius: float = 8.0',
    '',
  ])
  write('scripts/enemy.gd', [
    'extends Entity',
    '',
    '@export var equipment: String = ""',
    '',
    'func _physics_process(_delta: float) -> void:',
    '\tmove_and_slide()',
    '\tInput.is_action_pressed_forever("ui_right")',
    '',
  ])
  write('scripts/game_state.gd', ['extends Node', '', 'var score: int = 0', ''])
  // Good scene: engine members, own + inherited script exports, editor-only keys,
  // theme overrides, a sub-resource, an instanced child, a valid connection.
  write('scenes/enemy.tscn', [
    '[gd_scene load_steps=4 format=3 uid="uid://fixture1"]',
    '',
    '[ext_resource type="Script" path="res://scripts/enemy.gd" id="1_enemy"]',
    '',
    '[sub_resource type="CircleShape2D" id="CircleShape2D_body"]',
    'resource_local_to_scene = true',
    'radius = 10.0',
    '',
    '[node name="Enemy" type="CharacterBody2D"]',
    'collision_layer = 2',
    'motion_mode = 1',
    'script = ExtResource("1_enemy")',
    'max_health = 3',
    'body_radius = 12.0',
    'equipment = "sword"',
    '',
    '[node name="Shape" type="CollisionShape2D" parent="."]',
    'shape = SubResource("CircleShape2D_body")',
    '',
    '[node name="Hud" type="Control" parent="."]',
    'layout_mode = 3',
    'anchors_preset = 15',
    'anchor_right = 1.0',
    'offset_left = 4.0',
    'grow_horizontal = 2',
    'theme_override_colors/font_color = Color(1, 1, 1, 1)',
    'metadata/_edit_lock_ = true',
    '',
    '[connection signal="ready" from="Enemy" to="." method="_on_enemy_ready"]',
    '',
  ])
  write('scenes/main.tscn', [
    '[gd_scene load_steps=3 format=3 uid="uid://fixture2"]',
    '',
    '[ext_resource type="PackedScene" path="res://scenes/enemy.tscn" id="1_enemy"]',
    '',
    '[node name="Main" type="Node2D"]',
    '',
    '[node name="Enemy" parent="." instance=ExtResource("1_enemy")]',
    'position = Vector2(40, 40)',
    'max_health = 5',
    '',
  ])
  write('scenes/env.tres', [
    '[gd_resource type="Environment" load_steps=2 format=3 uid="uid://fixture3"]',
    '',
    '[resource]',
    'background_mode = 2',
    'ambient_light_energy = 0.5',
    'fog_light_energi = 0.4',
    '',
  ])
  // Deliberate mistakes: one per finding kind.
  write('scenes/broken.tscn', [
    '[gd_scene load_steps=3 format=3 uid="uid://fixture4"]',
    '',
    '[ext_resource type="Script" path="res://scripts/enemy.gd" id="1_enemy"]',
    '',
    '[node name="Broken" type="CharacterBody2D"]',
    'script = ExtResource("1_enemy")',
    'max_healt = 3',
    '',
    '[node name="Typo" type="Sprite2Dxx" parent="."]',
    '',
    '[node name="Wrong" type="Control" parent="."]',
    'clamp_text = true',
    '',
    '[connection signal="readyy" from="Broken" to="." method="_on_ready"]',
    '',
  ])
  write('scripts/bad.gd', [
    'extends Node',
    '',
    'func _ready() -> void:',
    '\tvar t := get_tree()',
    '\tt.create_timer_forever(1.0)',
    '',
  ])
  return root
}

function makeContext(workspaceRoot) {
  const registered = new Map()
  const sections = []
  // Host services are only reachable through `ctx.get(name)` / `ctx.inject`:
  // DSH >= 0.2.1 rejects a plain `ctx.<name>` read of an undeclared service
  // with `cannot get property "<name>" without inject`. This fixture mirrors
  // that rule so a direct read in the plugin fails the test suite.
  const services = {
    sandboxPolicy: { resolve: () => ({ workspaceRoot: workspaceRoot || docsRoot }) },
    timer: { setTimeout: (fn, ms) => setTimeout(fn, ms) },
  }
  const base = {
    logger: {
      info: (m) => { if (!quiet) console.log('  [info] ' + m) },
      warn: (m) => console.log('  [warn] ' + m),
      error: (m) => console.log('  [error] ' + m),
    },
    systemPrompt: { section: (s) => { sections.push(s); return () => {} } },
    tools: {
      register: (def) => {
        if (registered.has(def.name)) throw new Error('duplicate tool name ' + def.name)
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
    effect: (fn) => fn(),
    inject: () => {},
    fiber: { entry: null },
    get: (name) => services[name],
  }
  const ctx = new Proxy(base, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) return Reflect.get(target, prop, receiver)
      if (Reflect.has(services, prop)) {
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      }
      return undefined
    },
    has: (target, prop) => Reflect.has(target, prop) || Reflect.has(services, prop),
  })
  return { ctx, registered, sections }
}

if (!existsSync(join(docsRoot, 'classes', 'class_node.rst.txt'))) {
  console.error('bundled docs tree not found (did the package ship docs/?): ' + docsRoot)
  process.exit(2)
}

const fixture = buildFixture()
console.log('godot-docs harness — plugin ' + pluginName + ', bundled docs ' + docsRoot)
const { ctx, registered, sections } = makeContext(fixture)
applyPlugin(ctx)

async function call(tool, toolArgs, exec) {
  const def = registered.get(tool)
  assert.ok(def, 'tool not registered: ' + tool)
  const value = await def.execute(toolArgs || {}, exec || {})
  assert.ok(value !== null && typeof value === 'object', tool + ' must return an object')
  // The DSH layer demands lossless JSON, so round-trip every result.
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, tool + ' returned non-JSON values')
  return value
}

async function main() {
  console.log('\n[registration]')
  check('exports a name and NO Config: there is nothing to configure', () => {
    assert.equal(pluginName, 'godot-docs')
    assert.equal(godotDocs.Config, undefined, 'a Config export would reintroduce a docs path setting')
    assert.deepEqual(Object.keys(godotDocs).sort(), ['apply', 'inject', 'name'])
  })
  check('registers exactly the expected tools', () => {
    assert.deepEqual([...registered.keys()].sort(), [...TOOLS].sort())
  })
  check('no tool takes a docs path parameter', () => {
    for (const [tool, def] of registered) {
      for (const key of Object.keys(def.parameters)) {
        assert.ok(!/docs?_path/i.test(key), tool + ' exposes a docs path parameter: ' + key)
      }
    }
    assert.ok(!registered.has('godot_set_docs_path'), 'the set-docs-path tool must be gone')
  })
  check('registers the prompt sections, including conventions', () => {
    assert.ok(sections.length >= 2, 'sections: ' + sections.map((s) => s.name).join(','))
    for (const s of sections) assert.ok(typeof s.text === 'string' && s.text.length > 100)
    assert.ok(sections.some((s) => s.name === 'godot-docs:conventions'))
    // The old setup section told the agent to ask for a docs checkout; with the
    // docs bundled there is no setup to describe.
    assert.ok(!sections.some((s) => s.name === 'godot-docs:setup'), 'stale setup section')
  })
  check('every tool parameter carries a type', () => {
    for (const [name, def] of registered) {
      for (const [key, spec] of Object.entries(def.parameters)) {
        assert.ok(typeof spec.type === 'string', name + '.' + key + ' has no type')
      }
    }
  })

  console.log('\n[lookup: index and search]')
  const status = await call('godot_docs_status', {})
  check('status reports the bundled docs tree and detects its version', () => {
    assert.equal(status.docs_source, 'bundled')
    assert.equal(status.configured_docs_path, null, 'no docs path may be reported as configured')
    assert.equal(status.roots.length, 1)
    const r = status.roots[0]
    assert.equal(r.source, 'bundled')
    assert.equal(r.root, docsRoot, 'the index must be built from the packaged docs')
    assert.ok(r.pages > 1500, 'pages: ' + r.pages)
    assert.ok(r.classes > 1000, 'classes: ' + r.classes)
    assert.match(String(r.docs_version), /^\d+\.\d+$/)
    // The shipped artifact must be present AND in sync with docs/, otherwise the
    // plugin silently falls back to an 18-second scan. `npm run build:index`
    // regenerates it after any docs/ change.
    assert.equal(r.index_source, 'bundled-index', 'stale or missing data/docs-index.json.gz — run `npm run build:index`')
  })
  const searchMember = await call('godot_docs_search', { query: 'move_and_slide', limit: 4 })
  check('a member-name query ranks its class page first and anchors on the member', () => {
    const top = searchMember.results[0]
    assert.equal(top.rel, 'classes/class_characterbody2d')
    assert.equal(top.member, 'move_and_slide')
    assert.match(String(top.title), /CharacterBody2D\.move_and_slide/)
    // The excerpt must come from the member's own description in the Method
    // Descriptions section, not from the class introduction at the top.
    assert.ok(top.excerpt.length > 80, 'excerpt: ' + top.excerpt.slice(0, 60))
    assert.ok(top.line > 600, 'anchored at line ' + top.line)
  })
  const searchConcept = await call('godot_docs_search', { query: 'tilemap collision layer', scope: 'tutorials' })
  check('a concept query in tutorial scope returns guides only', () => {
    assert.ok(searchConcept.results.length > 0)
    for (const r of searchConcept.results) assert.ok(!r.rel.startsWith('classes/class_'), r.rel)
  })
  const searchNone = await call('godot_docs_search', { query: 'zzzz_not_a_godot_thing_zzzz' })
  check('an unmatched query fails softly', () => {
    assert.equal(searchNone.results.length, 0)
    assert.ok(typeof searchNone.hint === 'string')
  })

  console.log('\n[lookup: class / member / page]')
  const cls = await call('godot_docs_class', { class_name: 'CharacterBody2D', include_members: false })
  check('class lookup returns the inheritance chain and enum values', () => {
    assert.deepEqual(cls.ancestors, ['PhysicsBody2D', 'CollisionObject2D', 'Node2D', 'CanvasItem', 'Node', 'Object'])
    assert.deepEqual(cls.enums.MotionMode.values.map((v) => [v.name, v.value]), [
      ['MOTION_MODE_GROUNDED', '0'],
      ['MOTION_MODE_FLOATING', '1'],
    ])
  })
  const node2d = await call('godot_docs_class', { class_name: 'Node2D', include_members: false })
  check('a class with subclasses reports them', () => {
    assert.ok(node2d.subclass_count > 20, 'subclasses: ' + node2d.subclass_count)
    assert.ok(node2d.subclasses.includes('Camera2D'))
  })
  const member = await call('godot_docs_member', { class_name: 'CharacterBody2D', member: 'move_and_slide' })
  check('member lookup returns the signature block', () => {
    assert.equal(member.kind, 'method')
    assert.ok(member.signature.includes('move_and_slide'))
    assert.ok(member.text.length > 100)
    assert.equal(member.inherited, false)
  })
  const inherited = await call('godot_docs_member', { class_name: 'Node', member: 'get_property_list' })
  check('an inherited member resolves and names its declaring class', () => {
    assert.equal(inherited.member, 'get_property_list')
    assert.equal(inherited.declared_on, 'Object')
    assert.equal(inherited.inherited, true)
  })
  const constant = await call('godot_docs_member', { class_name: 'Node', member: 'NOTIFICATION_READY' })
  check('a constant reports its value', () => assert.equal(constant.value, '13'))
  const enumMember = await call('godot_docs_member', { class_name: 'Object', member: 'enum:ConnectFlags' })
  check('an enum member lists every value', () => {
    assert.equal(enumMember.kind, 'enum')
    assert.ok(enumMember.values.some((v) => v.name === 'CONNECT_DEFERRED' && v.value === '1'))
  })
  const page = await call('godot_docs_get', { path: 'classes/class_node#L1725-L1735' })
  check('page read honours a line anchor', () => {
    assert.equal(page.returned.first_line, 1725)
    assert.match(page.text, /add_child/)
  })
  const missingPage = await call('godot_docs_get', { path: 'no/such/page' })
  check('an unknown page fails softly', () => assert.ok(typeof missingPage.error === 'string'))

  console.log('\n[lookup: reverse, settings, samples]')
  const findMember = await call('godot_docs_find_member', { member: 'signal:body_entered', limit: 6 })
  check('reverse member lookup finds every declaring class', () => {
    assert.ok(findMember.matches.length >= 2)
    for (const m of findMember.matches) assert.equal(m.kind, 'signal')
  })
  const warnings = await call('godot_docs_project_settings', { prefix: 'debug/gdscript/warnings/', limit: 5 })
  check('the settings tool lists a branch of the tree', () => {
    assert.ok(warnings.match_count > 40, 'warnings: ' + warnings.match_count)
    assert.ok(warnings.settings.every((s) => s.startsWith('debug/gdscript/warnings/')))
  })
  const oneSetting = await call('godot_docs_project_settings', { setting: 'physics/2d/default_gravity' })
  check('one setting resolves to its documentation', () => {
    assert.equal(oneSetting.found, true)
    assert.match(oneSetting.signature, /default_gravity/)
  })
  const badSetting = await call('godot_docs_project_settings', { setting: 'physics/2d/gravity_default' })
  check('an unknown setting is reported with suggestions', () => {
    assert.equal(badSetting.found, false)
    assert.ok(badSetting.suggestions.includes('physics/2d/default_gravity'))
  })
  const code = await call('godot_docs_code', { query: 'body_entered signal area2d', limit: 1 })
  check('code samples come back as real GDScript', () => {
    assert.ok(code.sample_count > 0)
    assert.equal(code.samples[0].language, 'gdscript')
    assert.ok(code.samples[0].code.length > 10)
  })

  console.log('\n[lookup: conventions]')
  const catalogue = await call('godot_docs_conventions', { limit: 64 })
  check('every catalogued convention page exists in this docs tree', () => {
    assert.equal(catalogue.convention_topics.length, catalogue.count, 'the listing was truncated')
    const missing = catalogue.convention_topics.filter((c) => !c.available).map((c) => c.path)
    assert.deepEqual(missing, [], 'not in this docs tree: ' + missing.join(', '))
  })
  for (const [query, expected] of [
    ['naming', 'gdscript-style'],
    ['formatted strings', 'gdscript-format-strings'],
    ['c# differences', 'csharp-differences'],
    ['shader style', 'shaders-style'],
    ['threading', 'thread-safe-apis'],
  ]) {
    const hit = await call('godot_docs_conventions', { topic: query })
    check('"' + query + '" resolves to ' + expected, () => assert.equal(hit.topic, expected))
  }
  const unknownTopic = await call('godot_docs_conventions', { topic: 'zzz-not-a-topic' })
  check('an unknown topic offers the catalogue', () => {
    assert.ok(typeof unknownTopic.error === 'string')
    assert.ok(Array.isArray(unknownTopic.known_topics))
  })

  console.log('\n[fixture project: scripts + scenes + settings]')
  const analysed = await call('godot_docs_api_check', { paths: [fixture], include_ok: false })
  check('scene summary reports what was checked and what was suppressed', () => {
    const s = analysed.scenes
    assert.ok(s, 'no scene summary')
    assert.equal(s.files_checked, 4)
    assert.ok(s.properties_checked >= 20, JSON.stringify(s))
    assert.equal(s.instance_types_unresolved, 0, 'instanced scene roots must resolve')
    assert.ok(s.suppressed_script_exports >= 4, 'script exports must be recognised: ' + JSON.stringify(s))
    assert.ok(s.suppressed_editor_keys > 0 && s.suppressed_theme_overrides > 0)
  })
  check('exactly the planted mistakes are reported, each with a use site', () => {
    assert.deepEqual(analysed.missing.map((m) => m.symbol).sort(), [
      'CharacterBody2D.max_healt',       // typo'd script export in a scene
      'CharacterBody2D.readyy',          // signal that does not exist
      'Control.clamp_text',              // property that does not exist
      'Environment.fog_light_energi',    // typo'd resource property (.tres)
      'Input.is_action_pressed_forever', // script API mistake
      'Sprite2Dxx',                      // node type that does not exist
    ])
    for (const m of analysed.missing) {
      assert.ok(Array.isArray(m.uses) && m.uses.length > 0, 'no use site for ' + m.symbol)
      assert.ok(Number.isInteger(m.uses[0].line))
    }
    const signal = analysed.missing.find((m) => m.symbol === 'CharacterBody2D.readyy')
    assert.equal(signal.uses[0].via, 'signal connection')
  })
  const scriptsOnly = await call('godot_docs_api_check', { paths: [join(fixture, 'scripts')], include_ok: false })
  check('a directory scopes api_check to that directory', () => {
    assert.ok(scriptsOnly.checked >= 1, JSON.stringify(scriptsOnly))
    assert.ok(scriptsOnly.missing.some((m) => m.symbol === 'Input.is_action_pressed_forever'), JSON.stringify(scriptsOnly.missing))
    assert.ok(!scriptsOnly.missing.some((m) => m.symbol === 'CharacterBody2D.max_healt'), 'scene mistake leaked into a scripts-only scan')
  })
  const projectSettings = await call('godot_docs_project_settings', { path: fixture })
  check('project.godot validation flags only the planted settings', () => {
    assert.deepEqual(projectSettings.undocumented.map((u) => u.key).sort(), [
      'physics/2d/gravity_default',
      'rendering/renderer/nonexistent_option',
    ])
    assert.ok(projectSettings.documented >= 4, JSON.stringify(projectSettings))
  })
  const projectSearch = await call('godot_docs_project_search', { pattern: 'move_and_slide', path: fixture })
  check('project search finds call sites', () => {
    assert.ok(projectSearch.match_count >= 1)
    assert.match(projectSearch.matches[0].file, /\.gd$/)
  })
  const projectRegex = await call('godot_docs_project_search', { pattern: 'Input\\.is_action_\\w+', regex: true, path: fixture })
  check('project search supports regex', () => assert.ok(projectRegex.match_count >= 1))
  const projectNone = await call('godot_docs_project_search', { pattern: 'nothing_matches_this_anywhere', path: fixture })
  check('project search reports an empty result softly', () => {
    assert.equal(projectNone.match_count, 0)
    assert.ok(typeof projectNone.hint === 'string')
  })
  check('a directory without project.godot is reported as a fallback, not as a project', () => {
    // Regression: on Windows the host process runs from the DSH profile
    // directory, so a "closest ancestor" search that silently returns the
    // starting directory made `godot_docs_project_search` scan
    // ~/.dsh/profiles/<name> and answer "no matches" while claiming
    // "project.godot found in <profile>".
    const orphan = join(tmpdir(), 'godot-docs-harness-orphan')
    rmSync(orphan, { recursive: true, force: true })
    mkdirSync(join(orphan, 'scripts'), { recursive: true })
    writeFileSync(join(orphan, 'scripts', 'lonely.gd'), 'extends Node\n')
    const found = findProjectRoot(orphan)
    assert.equal(found.root, orphan)
    assert.equal(found.found_marker, false, 'no marker may be claimed without a project.godot')
    assert.equal(found.resolved_by, 'start')
  })
  check('an ancestor project.godot wins and is named as the marker match', () => {
    const nested = join(fixture, 'scripts')
    const found = findProjectRoot(nested)
    assert.equal(found.root, fixture)
    assert.equal(found.found_marker, true)
    assert.equal(found.resolved_by, 'project.godot')
    assert.equal(found.searched_from, nested)
  })
  checkAsync('a fallback root is reported without claiming a project.godot', async () => {
    const orphan = join(tmpdir(), 'godot-docs-harness-orphan')
    // The session cwd is the fallback base when no `path` is given, so the
    // scan must cover exactly that directory and admit it is not a project.
    const exec = { agent: { session: { header: { cwd: orphan } } } }
    const orphanSearch = await call('godot_docs_project_search', { pattern: 'extends' }, exec)
    assert.equal(orphanSearch.project_root, orphan)
    assert.equal(orphanSearch.found_project_godot, false)
    assert.equal(orphanSearch.resolved_by, 'start')
    assert.equal(orphanSearch.match_count, 1, 'the session cwd must be what gets scanned')
    const orphanEmpty = await call('godot_docs_project_search', { pattern: 'nothing_matches_this_anywhere' }, exec)
    assert.equal(orphanEmpty.match_count, 0)
    assert.equal(orphanEmpty.found_project_godot, false, 'an empty scan must not claim a project.godot either')
    assert.match(orphanEmpty.hint, /no project\.godot exists/)
    assert.equal(orphanEmpty.warning, 'project_root was resolved without a project.godot marker')
    const summary = analysed.project.find((p) => p.path === fixture)
    assert.ok(summary, 'fixture not in the api_check summary: ' + JSON.stringify(analysed.project))
    assert.equal(summary.project_godot_found, true)
    assert.equal(summary.resolved_by, 'project.godot')
    assert.equal(summary.project_root, fixture)
  })

  console.log('\n[built in, not local]')
  // The whole point of this release: an installation carries its own
  // documentation. Stale configuration from <= 0.3.x must be inert, and no
  // filesystem location on this machine may influence what gets served.
  const { ctx: ctx2, registered: reg2 } = makeContext(fixture)
  applyPlugin(ctx2, { docsPath: 'D:/definitely/not/here', extra: 'ignored' })
  const staleConfigStatus = await reg2.get('godot_docs_status').execute({}, {})
  check('a leftover docsPath config is ignored and the bundled docs still serve', () => {
    assert.ok(staleConfigStatus.roots.length === 1, JSON.stringify(staleConfigStatus.roots))
    assert.equal(staleConfigStatus.roots[0].source, 'bundled')
    assert.equal(staleConfigStatus.roots[0].root, docsRoot)
    assert.equal(staleConfigStatus.configured_docs_path, null)
  })
  const staleConfigSearch = await reg2.get('godot_docs_search').execute({ query: 'CharacterBody2D', limit: 1 }, {})
  check('search works from a config that names a nonexistent path', () => {
    assert.ok(staleConfigSearch.results.length > 0, JSON.stringify(staleConfigSearch))
  })
  check('the docs tools expose no way to point at another directory', () => {
    for (const [tool, def] of reg2) {
      for (const key of Object.keys(def.parameters)) {
        assert.ok(!/docs?_path/i.test(key), tool + ' exposes ' + key)
      }
    }
  })
  check('the bundled tree is complete on disk', () => {
    assert.ok(existsSync(join(docsRoot, 'classes', 'class_node.rst.txt')))
    assert.ok(existsSync(join(docsRoot, 'tutorials')))
    assert.ok(existsSync(join(docsRoot, 'index.rst.txt')))
  })

  console.log('\n' + (failures === 0
    ? `ALL ${checks} CHECKS PASSED`
    : `${failures} of ${checks} CHECKS FAILED`))
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('harness crashed:', e)
  process.exit(3)
})
