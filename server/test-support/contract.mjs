import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const WEB = new URL('../../web/src/lib/', import.meta.url);
const source = (name) => fileURLToPath(new URL(name, WEB));

/** 读出前端对每个接口返回值、每种推送事件的类型声明，拿真实的值去对。 */
export function pageTypes() {
  const files = ['api.ts', 'useStream.ts'].map(source);
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: [],
    strict: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const typeOf = (symbol, node) => checker.getTypeOfSymbolAtLocation(symbol, node);
  const resultOf = (type) => checker.getAwaitedType(type.getCallSignatures()[0].getReturnType());

  const [apiFile, streamFile] = files.map((file) => program.getSourceFile(file));
  const calls = new Map();
  for (const exported of checker.getExportsOfModule(checker.getSymbolAtLocation(apiFile))) {
    if (exported.name === 'setScope') calls.set('setScope', resultOf(typeOf(exported, apiFile)));
    if (!['api', 'topics', 'research', 'matrix'].includes(exported.name)) continue;
    for (const method of typeOf(exported, apiFile).getProperties()) {
      calls.set(`${exported.name}.${method.name}`, resultOf(typeOf(method, apiFile)));
    }
  }

  const events = new Map();
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText() === 'on' && node.typeArguments) {
      events.set(node.arguments[0].text, checker.getTypeFromTypeNode(node.typeArguments[0]));
    }
    ts.forEachChild(node, visit);
  };
  visit(streamFile);

  /** 对不上的地方，每处一句；空数组就是全对得上。 */
  const diff = (type, value, path) => {
    const wrong = () => [`${path} 应为 ${checker.typeToString(type)}，实际是 ${JSON.stringify(value)?.slice(0, 80)}`];
    const { flags } = type;
    if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return [];
    if (type.isUnion()) {
      const found = type.types.map((one) => diff(one, value, path));
      return found.find((d) => !d.length) ?? found.find((d) => !d[0].startsWith(`${path} 应为`)) ?? wrong();
    }
    if (type.isLiteral()) return value === type.value ? [] : wrong();
    if (flags & ts.TypeFlags.BooleanLiteral) return String(value) === checker.typeToString(type) ? [] : wrong();
    if (flags & ts.TypeFlags.Null) return value === null ? [] : wrong();
    if (flags & ts.TypeFlags.Undefined) return value === undefined ? [] : wrong();
    if (flags & ts.TypeFlags.String) return typeof value === 'string' ? [] : wrong();
    if (flags & ts.TypeFlags.Number) return typeof value === 'number' ? [] : wrong();
    if (typeof value !== 'object' || value === null || Array.isArray(value) !== checker.isArrayType(type)) return wrong();
    if (Array.isArray(value)) {
      const [item] = checker.getTypeArguments(type);
      return value.flatMap((v, i) => diff(item, v, `${path}[${i}]`));
    }
    const rest = checker.getIndexTypeOfType(type, ts.IndexKind.String);
    if (rest) return Object.entries(value).flatMap(([key, v]) => diff(rest, v, `${path}.${key}`));
    return checker.getPropertiesOfType(type).flatMap((prop) => {
      if (value[prop.name] === undefined && prop.flags & ts.SymbolFlags.Optional) return [];
      return diff(typeOf(prop, apiFile), value[prop.name], `${path}.${prop.name}`);
    });
  };
  return { calls, events, diff };
}

/** 前端自己的接口客户端，只把地址换成测试里的服务。 */
export async function pageClient(base) {
  const { outputText } = ts.transpileModule(fs.readFileSync(source('api.ts'), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  const js = outputText.replace(/^import .*'\.\/runtime';$/m, `const apiUrl = (path) => ${JSON.stringify(`${base}/api`)} + path;`);
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
}
