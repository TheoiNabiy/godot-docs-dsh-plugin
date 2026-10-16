/**
 * Scene / resource static analysis
 * ================================
 * `.tscn` and `.tres` files reference engine classes, node properties, resource
 * types and signals, all of which the class reference documents. That makes them
 * statically checkable against the same index the script checker uses, and it
 * catches a class of mistakes no script-level check can see: a typo'd property
 * name in a scene, a node type that does not exist, a signal that was renamed.
 *
 * The parser is deliberately tolerant: it only understands the text format
 * (`[gd_scene]`, `[ext_resource]`, `[sub_resource]`, `[node]`, `[resource]`,
 * `[connection]`) and ignores any section it does not know, because the format
 * grows over engine versions and a crash here would be worse than a missed check.
 *
 * Validation is dependency-injected (`isClass`, `findMember`, `scriptExports`,
 * `sceneRootType`) so this module stays pure and testable without a docs tree.
 */

export const SCENE_EXTENSIONS = ['.tscn', '.tres']

/**
 * Keys that exist only in the serialized format or only in the editor, and are
 * NOT documented class members. Reporting them would flag every real scene:
 * `layout_mode` and `anchors_preset` alone appear in almost every Control block.
 */
export const EDITOR_ONLY_KEYS = new Set([
  // node / resource block headers and structural markers
  'script', 'instance', 'index', 'groups', 'owner', 'parent', 'name', 'type',
  'editable', 'node_paths', 'unique_id', 'format', 'load_steps', 'uid', 'id',
  'resource_local_to_scene', 'resource_name', 'resource_path',
  'resource_scene_unique_id', 'resource_script_class',
  // editor-only Control layout helpers
  'layout_mode', 'anchors_preset',
])

/** True when a scene key is format/editor furniture rather than engine API. */
export function isEditorOnlyKey(key) {
  if (EDITOR_ONLY_KEYS.has(key)) return true
  // `theme_override_colors/font_color`, `theme_override_styles/panel`, ...
  if (key.startsWith('theme_override_')) return true
  // `metadata/_edit_lock_` and other per-node metadata.
  if (key.startsWith('metadata/')) return true
  return false
}

const ATTR_RE = /([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\]|\\.)*"|ExtResource\("[^"]*"\)|SubResource\("[^"]*"\)|[^\s\]]+)/g

function attrs(text) {
  const out = {}
  ATTR_RE.lastIndex = 0
  let m
  while ((m = ATTR_RE.exec(text)) !== null) {
    let value = m[2]
    if (value.startsWith('"')) value = value.slice(1, -1).replace(/\\(.)/g, '$1')
    else {
      const ref = /^(Ext|Sub)Resource\("([^"]*)"\)$/.exec(value)
      if (ref) value = { ref: ref[1] === 'Ext' ? 'ext' : 'sub', id: ref[2] }
    }
    out[m[1]] = value
  }
  return out
}

/**
 * Parse a `.tscn`/`.tres` file into its structural parts.
 * @returns {{kind:'scene'|'resource', type:string, extResources:Array, subResources:Array, nodes:Array, resourceProps:Array, connections:Array}}
 */
export function parseScene(text) {
  const lines = String(text).split(/\r?\n/)
  const result = {
    kind: 'resource',
    type: '',
    extResources: [],
    subResources: [],
    nodes: [],
    resourceProps: [],
    connections: [],
  }
  // The currently open property block: a node, a sub-resource or the .tres root.
  let block = null

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const line = raw.trim()
    if (line.length === 0 || line.startsWith(';')) continue

    if (line.startsWith('[')) {
      const head = /^\[([a-z_]+)\s*([^\]]*)\]$/.exec(line)
      if (!head) { block = null; continue }
      const section = head[1]
      const a = attrs(head[2])
      if (section === 'gd_scene' || section === 'gd_resource') {
        result.kind = section === 'gd_scene' ? 'scene' : 'resource'
        result.type = typeof a.type === 'string' ? a.type : ''
        if (result.type) result.typeLine = i + 1
        block = null
      } else if (section === 'ext_resource') {
        result.extResources.push({
          type: typeof a.type === 'string' ? a.type : '',
          path: typeof a.path === 'string' ? a.path : '',
          id: typeof a.id === 'string' ? a.id : '',
          line: i + 1,
        })
        block = null
      } else if (section === 'sub_resource') {
        const sub = {
          type: typeof a.type === 'string' ? a.type : '',
          id: typeof a.id === 'string' ? a.id : '',
          line: i + 1,
          props: [],
        }
        result.subResources.push(sub)
        block = sub
      } else if (section === 'node') {
        const node = {
          name: typeof a.name === 'string' ? a.name : '',
          type: typeof a.type === 'string' ? a.type : '',
          parent: typeof a.parent === 'string' ? a.parent : '',
          instance: a.instance && a.instance.ref === 'ext' ? a.instance.id : '',
          line: i + 1,
          props: [],
        }
        result.nodes.push(node)
        block = node
      } else if (section === 'resource') {
        block = { props: result.resourceProps, type: result.type, line: i + 1 }
      } else if (section === 'connection') {
        result.connections.push({
          signal: typeof a.signal === 'string' ? a.signal : '',
          from: typeof a.from === 'string' ? a.from : '',
          to: typeof a.to === 'string' ? a.to : '',
          method: typeof a.method === 'string' ? a.method : '',
          line: i + 1,
        })
        block = null
      } else {
        // Unknown section (sub-scene `[editable]`, future format additions).
        block = null
      }
      continue
    }

    if (!block) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_/]*$/.test(key)) continue
    const value = line.slice(eq + 1).trim()
    const ext = /^ExtResource\("([^"]*)"\)$/.exec(value)
    block.props.push({
      key,
      line: i + 1,
      // Resolved references are what the validator needs (a node's `script`, a
      // connection's target scene); the raw text is kept for diagnostics.
      ext_id: ext ? ext[1] : '',
      value,
    })
  }
  return result
}

/**
 * Validate a parsed scene/resource against the documentation.
 *
 * @param parsed result of parseScene()
 * @param options.file     project-relative path, for reporting
 * @param options.isClass  (name) => boolean
 * @param options.findMember (className, member) => {kind}|null
 * @param options.scriptExports (resPath) => Set<string>|null
 * @param options.sceneRootInfo (resPath) => {type, script}|null
 * @returns {{findings: Array, stats: object}}
 */
export function validateScene(parsed, options) {
  const {
    file = '',
    isClass = () => false,
    findMember = () => null,
    scriptExports = () => null,
    sceneRootInfo = () => null,
  } = options
  const findings = []
  const stats = {
    nodes: 0,
    properties: 0,
    suppressed_editor_keys: 0,
    suppressed_theme_overrides: 0,
    suppressed_script_exports: 0,
    sub_resources: 0,
    connections: 0,
    connections_unresolved: 0,
    instance_types_unresolved: 0,
  }

  /** Export sets that may legitimately name a property of this block. */
  const exportSetsFor = (props, extraScriptPath) => {
    const sets = []
    const scriptProp = props.find((p) => p.key === 'script')
    if (scriptProp && scriptProp.ext_id) {
      const ext = parsed.extResources.find((e) => e.id === scriptProp.ext_id)
      if (ext && ext.path) sets.push(scriptExports(ext.path))
    }
    if (extraScriptPath) sets.push(scriptExports(extraScriptPath))
    return sets.filter(Boolean)
  }

  const checkProperty = (className, prop, owner, exportSets) => {
    if (isEditorOnlyKey(prop.key)) {
      if (prop.key.startsWith('theme_override_')) stats.suppressed_theme_overrides++
      else stats.suppressed_editor_keys++
      return
    }
    if (exportSets.some((set) => set.has(prop.key))) {
      stats.suppressed_script_exports++
      return
    }
    if (findMember(className, prop.key)) return
    findings.push({
      symbol: className + '.' + prop.key,
      kind: 'scene_property',
      reason: 'property "' + prop.key + '" is not documented on ' + className + ' (own or inherited members were checked)',
      file,
      line: prop.line,
      node: owner,
      source: 'scene',
    })
  }

  // Resource types: the file's own type, plus every extension/sub-resource type.
  const checkType = (type, line, what, nodeName) => {
    if (!type) return
    if (isClass(type)) return
    findings.push({
      symbol: type,
      kind: 'scene_type',
      reason: what + ' type "' + type + '" is not a documented class',
      file,
      line,
      node: nodeName,
      source: 'scene',
    })
  }

  if (parsed.type) checkType(parsed.type, parsed.typeLine || 1, parsed.kind === 'scene' ? 'scene' : 'resource', '')
  for (const ext of parsed.extResources) {
    // `Script`, `PackedScene`, `Shader`, ... are all documented classes, so a
    // miss here means the type name is wrong.
    if (ext.type === 'Script' || ext.type === 'PackedScene') continue
    checkType(ext.type, ext.line, 'external resource')
  }

  for (const sub of parsed.subResources) {
    stats.sub_resources++
    checkType(sub.type, sub.line, 'sub-resource', sub.id)
    if (!isClass(sub.type)) continue
    const exportSets = exportSetsFor(sub.props)
    for (const prop of sub.props) checkProperty(sub.type, prop, sub.id || sub.type, exportSets)
  }

  // Node name -> class, so connections can be resolved.
  const nodeClass = new Map()
  for (const node of parsed.nodes) {
    stats.nodes++
    let cls = node.type
    let instancedScript = ''
    if (!cls && node.instance) {
      // An instanced node takes its class AND its script's exports from the
      // scene it instances, so the .tscn that places it can legally set those.
      const ext = parsed.extResources.find((e) => e.id === node.instance)
      const info = ext && ext.path ? sceneRootInfo(ext.path) : null
      if (info && info.type) {
        cls = info.type
        instancedScript = info.script || ''
      } else {
        stats.instance_types_unresolved++
      }
    }
    if (cls) {
      checkType(cls, node.line, 'node', node.name)
      nodeClass.set(node.parent && node.parent !== '.' ? node.parent + '/' + node.name : node.name, cls)
      nodeClass.set(node.name, cls)
    }
    if (!cls) continue
    const exportSets = exportSetsFor(node.props, instancedScript)
    for (const prop of node.props) {
      stats.properties++
      checkProperty(cls, prop, node.name, exportSets)
    }
  }

  // `.tres` root `[resource]` block.
  if (parsed.resourceProps.length > 0) {
    const cls = parsed.type
    if (cls && isClass(cls)) {
      const exportSets = exportSetsFor(parsed.resourceProps)
      for (const prop of parsed.resourceProps) {
        stats.properties++
        checkProperty(cls, prop, 'resource', exportSets)
      }
    }
  }

  for (const conn of parsed.connections) {
    stats.connections++
    const cls = nodeClass.get(conn.from)
    if (!cls) { stats.connections_unresolved++; continue }
    const member = findMember(cls, conn.signal)
    if (!member) {
      findings.push({
        symbol: cls + '.' + conn.signal,
        kind: 'scene_signal',
        reason: 'signal "' + conn.signal + '" is not documented on ' + cls + ' (the "from" node resolves to that class)',
        file,
        line: conn.line,
        node: conn.from,
        source: 'scene',
      })
    }
  }

  return { findings, stats }
}
