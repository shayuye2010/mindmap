import test from 'node:test'
import assert from 'node:assert/strict'
import { fingerprint, mergeNodes } from '../public/merge.mjs'

const root = { id: 'root', parent: null, text: 'root' }
const branch = (id, side = 'right') => ({ id, parent: 'root', text: id, side })
const child = (id, parent) => ({ id, parent, text: id })
const change = (nodes, id, fields) => nodes.map((node) => node.id === id ? { ...node, ...fields } : node)

function successful(result, expectedIds) {
  assert.ok(result.nodes, JSON.stringify(result))
  assert.equal(result.conflicts, undefined)
  const depths = new Map()
  for (const node of result.nodes) {
    assert.ok(!depths.has(node.id), `duplicate ${node.id}`)
    if (node.id === 'root') assert.equal(node.parent, null)
    else assert.ok(depths.has(node.parent), `unreachable or unordered ${node.id}`)
    const depth = node.id === 'root' ? 0 : depths.get(node.parent) + 1
    assert.ok(depth <= 12)
    if (depth === 1) assert.ok(['left', 'right'].includes(node.side))
    else assert.equal(node.side, undefined)
    depths.set(node.id, depth)
  }
  assert.equal(result.nodes[0].id, 'root')
  assert.ok(result.nodes.length <= 300)
  assert.deepEqual([...depths.keys()].sort(), [...expectedIds].sort())
  return result.nodes
}

function conflict(result, ...ids) {
  assert.equal(result.nodes, undefined)
  assert.ok(result.conflicts?.length)
  for (const id of ids) assert.ok(result.conflicts.includes(id), `missing conflict ${id}`)
}

const ids = (nodes) => nodes.map((node) => node.id)
const children = (nodes, parent) => ids(nodes.filter((node) => node.parent === parent))

test('merges independent field edits, retains fingerprint behavior and does not mutate snapshots', () => {
  const base = [root, branch('a'), child('x', 'a')]
  const local = change(base, 'x', { text: 'local', color: '#abcdef' })
  const remote = change(base, 'x', { image: 'remote.png' })
  const before = [base, local, remote].map(fingerprint)
  const result = successful(mergeNodes(base, local, remote), ids(base))
  assert.deepEqual(result[2], { id: 'x', parent: 'a', text: 'local', color: '#abcdef', image: 'remote.png' })
  assert.deepEqual([base, local, remote].map(fingerprint), before)
  assert.notEqual(fingerprint(result), fingerprint(base))
})

test('same-field conflicts can still be overridden without discarding other remote edits', () => {
  const base = [root, branch('a')]
  const local = change(base, 'a', { text: 'local' })
  const remote = change(base, 'a', { text: 'remote', color: '#123456' })
  conflict(mergeNodes(base, local, remote), 'a')
  const nodes = successful(mergeNodes(base, local, remote, true), ids(base))
  assert.deepEqual(nodes[1], { ...local[1], color: '#123456' })
})

test('preserves legacy local sibling ordering and concurrent insertions', () => {
  const a = branch('a')
  const x = child('x', 'a')
  const y = child('y', 'a')
  const z = child('z', 'a')
  const base = [root, a, x, y, z]
  const local = [root, a, z, child('l', 'a'), x, y]
  const remote = [root, a, x, child('r', 'a'), y, z]
  const result = successful(mergeNodes(base, local, remote), ['root', 'a', 'x', 'y', 'z', 'l', 'r'])
  assert.deepEqual(children(result, 'a'), ['z', 'l', 'r', 'x', 'y'])
  const reordered = [root, a, y, x, z]
  conflict(mergeNodes(base, local, reordered), 'z')
  const preferred = successful(mergeNodes(base, local, reordered, true), ['root', 'a', 'x', 'y', 'z', 'l'])
  assert.deepEqual(children(preferred, 'a'), ['z', 'l', 'x', 'y'])
})

test('keeps unrelated left and right root sibling reordering independent', () => {
  const a = branch('a', 'left')
  const b = branch('b', 'right')
  const c = branch('c', 'left')
  const d = branch('d', 'right')
  const base = [root, a, b, c, d]
  const local = [root, c, b, a, d]
  const remote = [root, a, d, c, b]
  const result = successful(mergeNodes(base, local, remote), ids(base))
  assert.deepEqual(children(result, 'root'), ['c', 'd', 'a', 'b'])
})

test('preserves appended subtree after destination siblings even with stale remote order and additions', () => {
  const a = branch('a', 'left')
  const b = branch('b')
  const x = { ...child('x', 'a'), color: '#abcdef', image: 'x.png' }
  const leaf = child('leaf', 'x')
  const p = child('p', 'b')
  const q = child('q', 'b')
  const base = [root, a, x, leaf, b, p, q]
  const local = [root, a, b, p, q, { ...x, parent: 'b' }, leaf]
  const remote = [root, a, { ...x, text: 'remote text' }, leaf, b, q, p, child('new', 'b')]
  const result = successful(mergeNodes(base, local, remote), [...ids(base), 'new'])
  assert.deepEqual(children(result, 'b'), ['q', 'p', 'new', 'x'])
  assert.deepEqual(result.find((node) => node.id === 'x'), { ...x, parent: 'b', text: 'remote text' })
  assert.deepEqual(children(result, 'x'), ['leaf'])
})

test('uses local relative placement for multiple reparented siblings while preserving remote-only additions', () => {
  const a = branch('a')
  const b = branch('b')
  const x = child('x', 'a')
  const y = child('y', 'a')
  const p = child('p', 'b')
  const q = child('q', 'b')
  const base = [root, a, x, y, b, p, q]
  const local = [root, a, b, p, { ...y, parent: 'b' }, { ...x, parent: 'b' }, q]
  const remote = [root, a, x, y, b, p, child('remote', 'b'), q]
  const result = successful(mergeNodes(base, local, remote), [...ids(base), 'remote'])
  assert.deepEqual(children(result, 'b'), ['p', 'y', 'x', 'remote', 'q'])
})

test('appends moved nodes to empty destinations and respects placement before first surviving sibling', () => {
  const a = branch('a')
  const b = branch('b')
  const x = child('x', 'a')
  const base = [root, a, x, b]
  const local = [root, a, b, { ...x, parent: 'b' }]
  const remote = [...base, child('r', 'b')]
  assert.deepEqual(children(successful(mergeNodes(base, local, remote), [...ids(base), 'r']), 'b'), ['r', 'x'])
  const p = child('p', 'b')
  const withSibling = [...base, p]
  const movedFirst = [...local, p]
  assert.deepEqual(children(successful(mergeNodes(withSibling, movedFirst, withSibling), ids(withSibling)), 'b'), ['x', 'p'])
})

test('does not reorder a remote-only move when local changes content', () => {
  const base = [root, branch('a'), child('x', 'a'), branch('b'), child('p', 'b')]
  const local = change(base, 'x', { text: 'edited' })
  const remote = [root, base[1], base[3], base[4], { ...base[2], parent: 'b' }]
  const result = successful(mergeNodes(base, local, remote), ids(base))
  assert.deepEqual(children(result, 'b'), ['p', 'x'])
  assert.equal(result.at(-1).text, 'edited')
})

test('retains independent concurrent reparenting and remote descendants', () => {
  const base = [root, branch('a'), child('x', 'a'), branch('b'), child('y', 'b'), branch('c'), child('p', 'c')]
  const local = [root, base[1], base[3], base[4], base[5], base[6], { ...base[2], parent: 'c' }]
  const remote = [root, base[1], base[2], child('new', 'x'), base[3], base[5], base[6], { ...base[4], parent: 'c' }]
  const result = successful(mergeNodes(base, local, remote), [...ids(base), 'new'])
  assert.deepEqual(children(result, 'c'), ['p', 'y', 'x'])
  assert.deepEqual(children(result, 'x'), ['new'])
})

test('reparenting into root retains local branch side and appends after existing branches', () => {
  const base = [root, branch('a', 'left'), child('x', 'a'), branch('b'), branch('c', 'left')]
  const local = [root, base[1], base[3], base[4], { ...base[2], parent: 'root', side: 'left' }]
  const remote = [...base, branch('r', 'left')]
  const result = successful(mergeNodes(base, local, remote), [...ids(base), 'r'])
  assert.deepEqual(children(result, 'root'), ['a', 'b', 'c', 'r', 'x'])
  assert.equal(result.at(-1).side, 'left')
})

test('conflicting reparent and direction changes are treated atomically in both directions', () => {
  const base = [root, branch('a'), branch('b', 'left')]
  const moved = [root, base[2], { ...child('a', 'b'), color: '#abcdef' }]
  const flipped = change(base, 'a', { side: 'left', text: 'edited' })
  conflict(mergeNodes(base, moved, flipped), 'a')
  conflict(mergeNodes(base, flipped, moved), 'a')
  const preferMoved = successful(mergeNodes(base, moved, flipped, true), ids(base))
  assert.deepEqual(preferMoved.at(-1), { ...child('a', 'b'), text: 'edited', color: '#abcdef' })
  const preferFlipped = successful(mergeNodes(base, flipped, moved, true), ids(base))
  assert.deepEqual(preferFlipped.find((node) => node.id === 'a'), { ...branch('a', 'left'), text: 'edited', color: '#abcdef' })
})

test('preserves local root promotion over a conflicting remote move when preferred', () => {
  const base = [root, branch('a'), child('x', 'a'), branch('b')]
  const local = [root, base[1], base[3], { ...base[2], parent: 'root', side: 'right' }]
  const remote = [root, base[1], base[3], { ...base[2], parent: 'b' }]
  conflict(mergeNodes(base, local, remote), 'x')
  const result = successful(mergeNodes(base, local, remote, true), ids(base))
  assert.deepEqual(result.at(-1), local.at(-1))
})

test('merging independent valid reparents cannot silently discard cyclic disconnected subtrees', () => {
  const a = branch('a')
  const b = branch('b')
  const c = branch('c')
  const leaf = child('leaf', 'a')
  const base = [root, a, leaf, b, c]
  const local = [root, b, child('a', 'b'), leaf, c]
  const remote = [root, a, leaf, child('b', 'a'), c]
  for (const preferLocal of [false, true]) conflict(mergeNodes(base, local, remote, preferLocal), 'a', 'b', 'leaf')
})

test('cannot merge a deleted destination with an orphaned remote insertion, even if preferred', () => {
  const a = branch('a')
  const base = [root, a]
  const local = [root]
  const remote = [...base, child('new', 'a')]
  for (const preferLocal of [false, true]) conflict(mergeNodes(base, local, remote, preferLocal), 'new')
  // In reverse, preferring the local insertion can restore its deleted parent.
  conflict(mergeNodes(base, remote, local), 'new')
  successful(mergeNodes(base, remote, local, true), ['root', 'a', 'new'])
})

test('cannot merge independent valid moves when the combined result exceeds depth 12', () => {
  const chain = (prefix, n) => Array.from({ length: n }, (_, i) => i === 0 ? branch(`${prefix}0`) : child(`${prefix}${i}`, `${prefix}${i - 1}`))
  const a = chain('a', 6)
  const b = chain('b', 6)
  const c = branch('c')
  const base = [root, ...a, ...b, c]
  const local = [root, ...a, child('b0', 'a5'), ...b.slice(1), c]
  const remote = [root, c, child('a0', 'c'), ...a.slice(1), ...b]
  successful(mergeNodes(base, local, base), ids(base))
  successful(mergeNodes(base, remote, base), ids(base))
  for (const preferLocal of [false, true]) conflict(mergeNodes(base, local, remote, preferLocal), 'b5')
})

test('rejects missing root, extra root, missing parent, invalid directions and duplicate IDs', () => {
  for (const [invalid, id] of [
    [[], 'root'],
    [[root, { ...branch('a'), parent: null }], 'a'],
    [[root, child('x', 'missing')], 'x'],
    [[root, child('a', 'root')], 'a'],
    [[root, branch('a', 'up')], 'a'],
    [[root, branch('a'), { ...child('x', 'a'), side: 'left' }], 'x'],
    [[root, branch('a'), branch('a')], 'a']
  ]) {
    for (const preferLocal of [false, true]) conflict(mergeNodes(invalid, invalid, invalid, preferLocal), id)
  }
})

test('cannot merge independent additions beyond the 300-node limit', () => {
  const base = [root, ...Array.from({ length: 298 }, (_, i) => branch(`a${i}`))]
  const local = [...base, branch('l')]
  const remote = [...base, branch('r')]
  for (const preferLocal of [false, true]) conflict(mergeNodes(base, local, remote, preferLocal), 'root')
})
