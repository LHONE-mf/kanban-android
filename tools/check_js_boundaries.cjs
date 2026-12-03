const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(process.argv.find(arg => arg.startsWith('--root='))?.slice(7) || path.join(__dirname, '..'));
const bundle = path.join(root, 'app/src/main/assets/kanban.js');
const sources = path.join(root, 'app/src/main/js-src');
const text = fs.readFileSync(bundle, 'utf8');
const parts = fs.readdirSync(sources).filter(name => name.endsWith('.js')).map(name => {
  const section = fs.readFileSync(path.join(sources, name), 'utf8');
  const start = text.indexOf(section);
  if (start < 0 || text.indexOf(section, start + 1) >= 0) throw Error(`Rebuild the bundle: ${name}`);
  return { name, start, end: start + section.length };
});

const program = ts.createProgram([bundle], { allowJs: true, noLib: true });
const code = program.getSourceFile(bundle);
const checker = program.getTypeChecker();
const sectionOf = node => {
  if (node.getSourceFile() !== code) return undefined;
  const start = node.getStart(code);
  return parts.find(part => start >= part.start && start < part.end);
};
const edges = new Map(parts.map(({ name }) => [name, new Set()]));
const violations = { storageInternals: [], taskWrites: [], taskListWrites: [], storageDependencies: [], taskListDependencies: [], modelDependencies: [] };
const storageNames = new Set(['DB_NAME', 'DB_VERSION', 'STORE_TASKS', 'STORE_SETTINGS', 'STORE_MEDIA', 'db', 'indexedDB', 'openDB', 'wrapTxError']);
const taskListWrites = new Set([
  'publishBoardTaskLists', 'registerEmptyTaskBoard', 'forgetTaskBoard',
  'appendCommittedBoardTasks', 'updateCommittedBoardTasks', 'removeCommittedBoardTasks'
]);
const mutators = new Set(['copyWithin', 'fill', 'pop', 'push', 'reverse', 'shift', 'sort', 'splice', 'unshift']);

function taskAlias(node, visited = new Set()) {
  if (!node || visited.has(node)) return false;
  visited.add(node);
  if (ts.isParenthesizedExpression(node)) return taskAlias(node.expression, visited);
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const key = ts.isPropertyAccessExpression(node) ? node.name.text :
      ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : null;
    if (ts.isIdentifier(node.expression) && node.expression.text === 'state' &&
        ['tasks', '_tasksByBoard'].includes(key)) return true;
    return taskAlias(node.expression, visited);
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'tasksOnBoard') return true;
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      ['at', 'find', 'findLast'].includes(node.expression.name.text)) {
    return taskAlias(node.expression.expression, visited);
  }
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl)) {
      if (ts.isForOfStatement(decl.parent.parent)) return taskAlias(decl.parent.parent.expression, visited);
      return taskAlias(decl.initializer, visited);
    }
  }
  return false;
}

function mutatesTasks(node) {
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    return op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment &&
      (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left)) && taskAlias(node.left);
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    return mutators.has(node.expression.name.text) && taskAlias(node.expression.expression);
  }
  if (ts.isDeleteExpression(node)) return taskAlias(node.expression);
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) return taskAlias(node.operand);
  return false;
}

function visit(node) {
  const section = sectionOf(node);
  if (section) {
    const location = () => `${section.name}:${text.slice(section.start, node.getStart(code)).split('\n').length}`;
    if (ts.isIdentifier(node)) {
      for (const decl of checker.getSymbolAtLocation(node)?.declarations || []) {
        const owner = sectionOf(decl);
        if (owner && owner !== section) edges.get(section.name).add(owner.name);
      }
      if (!['core.js', 'board-tasks.js'].includes(section.name) && taskListWrites.has(node.text)) {
        violations.taskListWrites.push(`${location()} ${node.text}`);
      }
      if (section.name !== 'storage.js' && storageNames.has(node.text)) {
        violations.storageInternals.push(`${location()} ${node.text}`);
      }
    }
    if (section.name !== 'core.js' && mutatesTasks(node)) {
      violations.taskWrites.push(`${location()} ${node.getText(code).split('\n')[0]}`);
    }
  }
  ts.forEachChild(node, visit);
}
visit(code);

function reachable(name, seen = new Set()) {
  if (seen.has(name)) return seen;
  seen.add(name);
  for (const target of edges.get(name)) reachable(target, seen);
  return seen;
}
const classified = new Set();
const cycles = [];
for (const name of edges.keys()) {
  if (classified.has(name)) continue;
  const component = [...reachable(name)].filter(target => reachable(target).has(name));
  for (const member of component) classified.add(member);
  if (component.length > 1) cycles.push(component.sort());
}
violations.storageDependencies = [...(edges.get('storage.js') || [])];
violations.taskListDependencies = [...(edges.get('board-tasks.js') || [])];
violations.modelDependencies = [...edges.get('core.js')].filter(name => name !== 'board-tasks.js' && name !== 'storage.js');
console.log(JSON.stringify({
  edges: Object.fromEntries([...edges].map(([name, targets]) => [name, [...targets].sort()])),
  cycles, ...violations
}, null, 2));
if (!process.argv.includes('--report') && Object.values(violations).some(findings => findings.length)) process.exitCode = 1;
