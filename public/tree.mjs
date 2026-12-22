export function childrenByParent(nodes) {
  const children = new Map(nodes.map((node) => [node.id, []]))
  for (const node of nodes.slice(1)) children.get(node.parent).push(node)
  return children
}

export function parentOptions(nodes, id) {
  const source = nodes.find((node) => node.id === id)
  if (!source || source.parent === null) return []
  const children = childrenByParent(nodes)
  const subtree = new Set()
  let height = 0
  function collect(node, depth) {
    subtree.add(node.id)
    height = Math.max(height, depth)
    for (const child of children.get(node.id)) collect(child, depth + 1)
  }
  collect(source, 0)

  const options = []
  function visit(node, depth, path) {
    if (subtree.has(node.id)) return
    const label = path ? path + ' / ' + node.text : node.text
    if (depth + 1 + height <= 12 && node.id !== source.parent) options.push({ id: node.id, label })
    for (const child of children.get(node.id)) visit(child, depth + 1, label)
  }
  visit(nodes[0], 0, '')
  return options
}

export function filterParentOptions(options, query) {
  const keywords = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return options.filter(({ label }) => {
    const path = label.toLowerCase()
    return keywords.every((keyword) => {
      let index = 0
      for (const character of keyword) {
        index = path.indexOf(character, index)
        if (index < 0) return false
        index += character.length
      }
      return true
    })
  })
}

export function reparentNode(nodes, id, parent) {
  if (!parentOptions(nodes, id).some((option) => option.id === parent)) return
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const source = byId.get(id)
  const children = childrenByParent(nodes)
  const siblings = children.get(source.parent)
  siblings.splice(siblings.indexOf(source), 1)
  const moved = { ...source, parent }
  if (parent === 'root') {
    let branch = source
    while (branch.parent !== 'root') branch = byId.get(branch.parent)
    moved.side = branch.side
  } else delete moved.side
  children.get(parent).push(moved)

  const result = []
  function visit(node) {
    result.push(node)
    for (const child of children.get(node.id)) visit(child)
  }
  visit(nodes[0])
  return result
}
