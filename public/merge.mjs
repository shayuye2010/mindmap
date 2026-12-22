const fields = ['parent', 'text', 'side', 'image', 'color']
const contentFields = ['text', 'image', 'color']
const fieldValue = (node, key) => node?.[key]
const samePosition = (a, b) => a.parent === b.parent && a.side === b.side
const sameNode = (a, b) => !!a && !!b && fields.every((key) => fieldValue(a, key) === fieldValue(b, key))

export const fingerprint = (nodes) => JSON.stringify(nodes.map((node) => [node.id, ...fields.map((key) => fieldValue(node, key))]))

function siblingOrders(nodes, groups) {
  const orders = new Map()
  for (const { id } of nodes) {
    const group = groups.get(id)
    if (group === undefined) continue
    if (!orders.has(group)) orders.set(group, [])
    orders.get(group).push(id)
  }
  return orders
}

const sameOrder = (a, b) => a.every((id, index) => id === b[index])

function placeLocalNodes(local, originals, theirs, merged, siblings) {
  const localChildren = new Map()
  for (const node of local) {
    const result = merged.get(node.id)
    if (!result || result.parent !== node.parent) continue
    if (!localChildren.has(node.parent)) localChildren.set(node.parent, [])
    localChildren.get(node.parent).push(node.id)
  }
  const reparented = (id) => {
    const parent = merged.get(id).parent
    return originals.has(id) && (originals.get(id).parent !== parent ||
      (theirs.has(id) && theirs.get(id).parent !== parent))
  }
  const needsPlacement = (id) => !theirs.has(id) || reparented(id)

  // Treat consecutive local insertions/moves as a run. Unchanged destination
  // siblings keep the order already merged above, including remote-only nodes.
  for (const [parent, order] of localChildren) {
    const items = siblings.get(parent)
    for (let start = 0; start < order.length;) {
      if (!needsPlacement(order[start])) {
        start++
        continue
      }
      let end = start + 1
      while (end < order.length && needsPlacement(order[end])) end++
      const run = order.slice(start, end)
      const predecessor = order[start - 1]
      const successor = order[end]
      const includesMove = run.some(reparented)
      // Preserve the existing insertion policy; for a reparenting, also honor
      // a move to the front or an append at the destination, even on stale data.
      if (predecessor !== undefined || includesMove) {
        for (const id of run) items.splice(items.indexOf(id), 1)
        const index = includesMove && successor === undefined ? items.length
          : predecessor !== undefined ? items.indexOf(predecessor) + 1
            : items.indexOf(successor)
        items.splice(index, 0, ...run)
      } else {
        // A first insertion has no predecessor; leave it where the merge
        // placed it, then preserve the relative order of subsequent ones.
        for (const id of run.slice(1)) items.splice(items.indexOf(id), 1)
        items.splice(items.indexOf(run[0]) + 1, 0, ...run.slice(1))
      }
      start = end
    }
  }
}

function orderedTree(merged, siblings, conflicts) {
  const invalid = new Set()
  const nodes = []
  const visited = new Set()
  if (merged.size > 300 || merged.get('root')?.parent !== null) invalid.add('root')

  function visit(id, depth) {
    if (visited.has(id) || depth > 12) {
      invalid.add(id)
      return
    }
    const node = merged.get(id)
    visited.add(id)
    nodes.push(node)
    if (depth === 1 ? !['left', 'right'].includes(node.side) : node.side !== undefined) invalid.add(id)
    for (const child of siblings.get(id) || []) visit(child, depth + 1)
  }
  if (merged.has('root') && merged.get('root').parent === null) visit('root', 0)
  // Missing parents, extra roots and disconnected cycles cannot be reached
  // from the root. Never return just the reachable part of the merged map.
  for (const id of merged.keys()) {
    if (!visited.has(id)) invalid.add(id)
  }
  if (invalid.size) return { conflicts: [...new Set([...conflicts, ...invalid])] }
  return { nodes }
}

export function mergeNodes(base, local, remote, preferLocal = false) {
  const originals = new Map(base.map((node) => [node.id, node]))
  const mine = new Map(local.map((node) => [node.id, node]))
  const theirs = new Map(remote.map((node) => [node.id, node]))
  const merged = new Map(theirs)
  const conflicts = new Set()
  // Maps must not hide duplicate node IDs in any of the snapshots.
  for (const snapshot of [base, local, remote]) {
    const seen = new Set()
    for (const { id } of snapshot) {
      if (seen.has(id)) conflicts.add(id)
      seen.add(id)
    }
  }
  if (conflicts.size) return { conflicts: [...conflicts] }

  for (const [id, old] of originals) {
    const next = mine.get(id)
    const current = theirs.get(id)
    if (!next) {
      if (current && !sameNode(old, current)) conflicts.add(id)
      merged.delete(id)
    } else if (!current) {
      if (!sameNode(old, next)) {
        conflicts.add(id)
        if (preferLocal) merged.set(id, next)
      }
    } else {
      const node = { ...current }
      // Parent and root direction are one structural change. Merging them
      // independently could leave a promoted branch without a side, or a
      // demoted node with a root-only direction (even with preferLocal).
      if (!samePosition(old, next)) {
        if (!samePosition(old, current) && !samePosition(next, current)) conflicts.add(id)
        node.parent = next.parent
        if (next.side === undefined) delete node.side
        else node.side = next.side
      }
      for (const key of contentFields) {
        if (fieldValue(next, key) === fieldValue(old, key)) continue
        if (fieldValue(current, key) !== fieldValue(old, key) && fieldValue(current, key) !== fieldValue(next, key)) conflicts.add(id)
        if (next[key] === undefined) delete node[key]
        else node[key] = next[key]
      }
      merged.set(id, node)
    }
  }
  for (const [id, node] of mine) {
    if (originals.has(id)) continue
    if (theirs.has(id) && !sameNode(node, theirs.get(id))) conflicts.add(id)
    merged.set(id, node)
  }

  // A subtree deletion also conflicts with a concurrent insertion into it.
  for (const node of merged.values()) {
    let parent = node.parent
    while (parent !== null && !merged.has(parent)) {
      conflicts.add(node.id)
      const ancestor = mine.get(parent)
      if (!preferLocal || !ancestor) break
      merged.set(parent, ancestor)
      parent = ancestor.parent
    }
  }
  const siblings = new Map()
  for (const node of merged.values()) {
    if (!siblings.has(node.parent)) siblings.set(node.parent, [])
    siblings.get(node.parent).push(node.id)
  }

  // Compare the order of surviving siblings separately from insertions and deletions.
  const groups = new Map()
  for (const { id, parent, side } of base) {
    const next = mine.get(id)
    const current = theirs.get(id)
    if (parent === null || !next || !current) continue
    if (next.parent !== parent || current.parent !== parent || next.side !== side || current.side !== side) continue
    groups.set(id, parent === 'root' ? ':' + side : parent)
  }
  const localOrders = siblingOrders(local, groups)
  const remoteOrders = siblingOrders(remote, groups)
  for (const [group, original] of siblingOrders(base, groups)) {
    const localOrder = localOrders.get(group)
    const remoteOrder = remoteOrders.get(group)
    if (sameOrder(original, localOrder) || sameOrder(localOrder, remoteOrder)) continue
    if (!sameOrder(original, remoteOrder)) {
      original.forEach((id, index) => { if (localOrder[index] !== remoteOrder[index]) conflicts.add(id) })
      if (!preferLocal) continue
    }
    const parent = originals.get(original[0]).parent
    let index = 0
    siblings.set(parent, siblings.get(parent).map((id) => groups.get(id) === group ? localOrder[index++] : id))
  }
  if (conflicts.size && !preferLocal) return { conflicts: [...conflicts] }

  // Conflicting field edits can be overridden, but an invalid tree cannot.
  placeLocalNodes(local, originals, theirs, merged, siblings)
  return orderedTree(merged, siblings, conflicts)
}
