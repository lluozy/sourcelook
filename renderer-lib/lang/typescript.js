(function (root) {
'use strict';
/* TypeScript 规则表：以 JavaScript 规则为底，换 TypeScript grammar，
 * 补上 TS 独有的声明节点（interface / type alias / enum / namespace /
 * 类型注解 / 可选参数 / 属性签名）。
 *
 * 形状依据 tree-sitter-typescript（tree-sitter-wasms 0.1.13 自带的
 * tree-sitter-typescript.wasm / tree-sitter-tsx.wasm），不是 JS grammar：
 * JS grammar 会把 `x: T` 的类型注解当成参数名，产出假符号。
 *
 * .tsx 用单独的 grammar（JSX 是 TypeScript 的超集语法），规则相同 ——
 * 条目只覆盖 grammar 槽，其余沿借用链取本表的。
 */
const L = root.Lang;
if (!L) throw new Error('lang/registry.js must load before lang/typescript.js');
const js = L.tableFor('javascript');
if (!js) throw new Error('lang/javascript.js must load before lang/typescript.js');
const jsSyntax = js.syntax || {};
const jsLex = js.lexical || {};

/* JS 词表之外、TS 才有的词（类型关键字与声明修饰符）。 */
const TS_KEYWORDS = [
  'abstract', 'any', 'as', 'asserts', 'bigint', 'boolean', 'declare', 'enum',
  'implements', 'infer', 'interface', 'is', 'keyof', 'namespace', 'never',
  'number', 'object', 'override', 'readonly', 'satisfies', 'string', 'symbol',
  'type', 'undefined', 'unique', 'unknown', 'void'
];
const TS_TYPES = ['any', 'unknown', 'never', 'void', 'string', 'number',
  'boolean', 'symbol', 'bigint', 'object', 'undefined', 'null'];

L.register('typescript', {
  id: 'typescript',
  name: 'TypeScript',
  indexId: 10,
  extensions: ['ts', 'mts', 'cts'],
  /* 词法 / 导入 / kind 词汇沿用 JS，语法块整块换成 TS 形状。 */
  borrows: 'javascript',

  lexical: Object.assign({}, jsLex, {
    keywords: (jsLex.keywords || []).concat(TS_KEYWORDS),
    colorKeywords: (jsLex.colorKeywords || []).concat(TS_KEYWORDS),
    keywordReason: 'TypeScript 关键字',
    colorTypes: TS_TYPES.concat(jsLex.colorTypes || [])
  }),

  imports: {
    nodeTypes: ['import_statement'],
    /* 单行 import 走正则；多行 import 由 nt.path 的 source 字段兜底。 */
    line: '^[ \\t]*import\\s+(?:type\\s+)?[\\s\\S]*?from\\s+[\'"]([^\'"]+)[\'"]',
    resolve: 'module',
    label: 'import',
    target: 'path',
    wholeLine: false
  },

  symbols: {
    kinds: js.symbols.kinds,
    indexKinds: js.symbols.indexKinds,
    kindMap: Object.assign({}, js.symbols.kindMap, {
      typedef: 'type', enum: 'type', module: 'module'
    }),
    kindLabel: Object.assign({}, js.symbols.kindLabel, {
      enum: '枚举', typedef: '类型'
    }),
    indexKindLabel: Object.assign({}, js.symbols.indexKindLabel, {
      class: '类', enum: '枚举', typedef: '类型别名', module: '命名空间'
    })
  },

  syntax: Object.assign({}, jsSyntax, {
    grammar: 'tree-sitter-typescript.wasm',

    nt: {
      name: 'name', pattern: 'pattern', body: 'body', type: 'type',
      returnType: 'return_type', value: 'value', path: 'source',
      identifier: 'identifier', typeIdentifier: 'type_identifier',
      fieldIdentifier: 'property_identifier',
      parameters: 'parameters', parameterList: 'formal_parameters',

      /* 有参数表、产出 function 符号的节点（含只有签名没有体的重载/抽象方法） */
      functionDefinition: ['function_declaration', 'function_expression',
        'method_definition', 'function_signature', 'method_signature',
        'abstract_method_signature'],
      /* 这些只用来认「类名」，kind 由 declKinds 给 */
      classDefinition: ['class_declaration', 'abstract_class_declaration',
        'interface_declaration'],
      variableDeclaration: 'variable_declarator',

      callExpression: 'call_expression',
      function: 'function', arguments: 'arguments', argumentList: 'arguments',
      selectorExpression: 'member_expression',
      selectorField: 'property', selectorOperand: 'object',
      expressionStatement: 'expression_statement',
      returnStatement: 'return_statement',
      compoundStatement: 'statement_block',
      assignmentExpression: 'assignment_expression',
      binaryExpression: 'binary_expression',
      eq: '=', star: '*'
    },

    declNodes: [
      'function_declaration', 'function_expression', 'method_definition',
      'function_signature', 'method_signature', 'abstract_method_signature',
      'class_declaration', 'abstract_class_declaration', 'interface_declaration',
      'type_alias_declaration', 'enum_declaration', 'internal_module',
      'variable_declarator', 'public_field_definition', 'property_signature'
    ],
    declKinds: {
      class_declaration: 'class',
      abstract_class_declaration: 'class',
      interface_declaration: 'class',
      type_alias_declaration: 'typedef',
      enum_declaration: 'enum',
      internal_module: 'module',
      variable_declarator: 'variable',
      public_field_definition: 'member',
      property_signature: 'member'
    },
    /* 属性签名只有直接挂在 interface_body 下才是「接口成员」；内联对象类型
       `{ tool: string }` 里的属性属于一个没有名字的类型，挂到外层函数/类上
       就是假符号。方法签名同理（接口方法、环境类 `declare class` 的方法）。 */
    declOnlyIn: {
      property_signature: ['interface_body'],
      method_signature: ['interface_body', 'class_body']
    },
    /* 参数的名字在 `pattern` 字段里（`required_parameter` / `optional_parameter`），
       由 paramsOf / isDeclarationName 共用这一条。 */
    declPatterns: ['required_parameter', 'optional_parameter'],
    /* 名字是解构模式时展开成叶子（`const { a, b: c } = obj` 声明 a / c）。 */
    namePatterns: {
      types: ['object_pattern', 'array_pattern'],
      names: ['identifier', 'shorthand_property_identifier_pattern'],
      skipFields: ['right']
    },
    /* 声明判定完全由「名字字段 / pattern 字段」决定；类/接口名进 declContext
       会把 `extends Base` 的 Base 当成声明，丢掉继承引用。 */
    declContext: [],
    useContext: jsSyntax.useContext,
    patterns: { declaratorish: 'identifier$|type_identifier$|property_identifier$' },
    /* 类型注解的文本是 ": number"，索引里只要 number；返回类型同形。 */
    stripTypePrefix: [':'],
    declParent: true,
    /* `f!.x` / `(f).x` 里的 callee 名字被包装节点包着。 */
    calleeWrappers: ['non_null_expression', 'parenthesized_expression'],
    roles: { read: 'read', write: 'write', call: 'call', address: 'address', type: 'type', field: 'field' },
    memberOps: ['.', '?.']
  })
});

/* .tsx：同一套规则，JSX 用单独的 grammar（泛型箭头函数的消歧不同）。
 * indexId 与 .ts 相同：同一个语言池，否则在 .tsx 里点 .ts 的定义、查引用
 * 都会被池边界切开。 */
L.register('typescript-tsx', {
  id: 'typescript-tsx',
  name: 'TypeScript',
  indexId: 10,
  extensions: ['tsx'],
  borrows: 'typescript',
  syntax: { grammar: 'tree-sitter-tsx.wasm' }
});
})(typeof window !== 'undefined' ? window : globalThis);
