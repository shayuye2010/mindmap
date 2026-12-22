import test from 'node:test'
import assert from 'node:assert/strict'
import { filterParentOptions, parentOptions, reparentNode } from '../public/tree.mjs'

const node = (id, parent, fields = {}) => ({ id, parent, text: id, ...fields })
const root = node('root', null)
const a = node('a', 'root', { side: 'left' })
const b = node('b', 'root', { side: 'right' })
const c = node('c', 'a', { color: '#123456', image: 'a'.repeat(64) + '.png' })
const d = node('d', 'b')
const e = node('e', 'c')
const f = node('f', 'a')
const nodes = [root, a, b, c, d, e, f].map(Object.freeze)
Object.freeze(nodes)
const ids = (items) => items.map((item) => item.id)

test('moves a non-contiguous subtree and appends it to the destination', () => {
  const moved = reparentNode(nodes, 'c', 'b')
  assert.deepEqual(ids(moved), ['root', 'a', 'f', 'b', 'd', 'c', 'e'])
  assert.deepEqual(moved.find((item) => item.id === 'c'), { ...c, parent: 'b' })
  assert.equal(moved.find((item) => item.id === 'e'), e)
  assert.equal(c.parent, 'a')
})

test('promotes a node to the root with its original branch direction', () => {
  const moved = reparentNode(nodes, 'c', 'root')
  assert.deepEqual(ids(moved), ['root', 'a', 'f', 'b', 'd', 'c', 'e'])
  assert.deepEqual(moved.find((item) => item.id === 'c'), { ...c, parent: 'root', side: 'left' })
})

test('demotes a root branch and removes its direction metadata', () => {
  const moved = reparentNode(nodes, 'a', 'd')
  assert.deepEqual(ids(moved), ['root', 'b', 'd', 'a', 'c', 'e', 'f'])
  assert.deepEqual(moved.find((item) => item.id === 'a'), node('a', 'd'))
})

test('lists eligible destinations in hierarchy order with full paths', () => {
  assert.deepEqual(parentOptions(nodes, 'c'), [
    { id: 'root', label: 'root' },
    { id: 'f', label: 'root / a / f' },
    { id: 'b', label: 'root / b' },
    { id: 'd', label: 'root / b / d' }
  ])
  assert.deepEqual(parentOptions(nodes, 'root'), [])
  assert.deepEqual(parentOptions(nodes, 'missing'), [])
})

test('filters parent paths with partial, non-consecutive and case-insensitive keywords', () => {
  const options = [
    { id: 'a', label: '项目 / 销售管理 / 合同管理' },
    { id: 'b', label: '项目 / 财务管理 / 合同管理' },
    { id: 'c', label: '项目 / OA办公' }
  ]
  assert.deepEqual(ids(filterParentOptions(options, '合同')), ['a', 'b'])
  assert.deepEqual(ids(filterParentOptions(options, '销售 合同')), ['a'])
  assert.deepEqual(ids(filterParentOptions(options, '财同')), ['b'])
  assert.deepEqual(ids(filterParentOptions(options, '  oa  ')), ['c'])
  assert.deepEqual(filterParentOptions(options, '不存在'), [])
  assert.deepEqual(filterParentOptions(options, '  '), options)
})

test('filters only legal destinations', () => {
  const options = parentOptions(nodes, 'c')
  assert.deepEqual(ids(filterParentOptions(options, 'root')), ['root', 'f', 'b', 'd'])
  assert.deepEqual(filterParentOptions(options, 'e'), [])
})

test('rejects the root, same parent, self, descendants and missing nodes', () => {
  for (const [id, parent] of [['root', 'a'], ['a', 'root'], ['c', 'c'], ['a', 'e'], ['c', 'e'], ['c', 'missing'], ['missing', 'b']]) {
    assert.equal(reparentNode(nodes, id, parent), undefined)
  }
})

test('rejects a previously legal drop target after the tree changes', () => {
  assert.ok(parentOptions(nodes, 'c').some(({ id }) => id === 'b'))
  const updated = reparentNode(nodes, 'b', 'e')
  assert.ok(updated)
  assert.equal(reparentNode(updated, 'c', 'b'), undefined)
  assert.deepEqual(parentOptions([root, a], 'a'), [])
})

test('accounts for the full subtree height when enforcing maximum depth', () => {
  const chain = [b, ...Array.from({ length: 10 }, (_, i) => node('chain' + i, i === 0 ? 'b' : 'chain' + (i - 1)))]
  const deep = [root, a, c, e, ...chain]
  assert.equal(reparentNode(deep, 'c', 'chain9'), undefined)
  const moved = reparentNode(deep, 'c', 'chain8')
  assert.ok(moved)
  assert.equal(moved.at(-1).id, 'e')
})
