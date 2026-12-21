/**
 * C#, Ruby and Kotlin symbol extraction: the grammars parse, the files are
 * indexable, chunks carry the definitions' names, and an exact-symbol (BM25)
 * search puts the defining file first.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAstGraph, chunkRepo, parseFile, supportedLanguages, treeSitterFallbackCount } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk, TreeSitterEntity } from '@esankhan3/anvil-knowledge-core';
import { isSourceFile, langFromExt } from '../file-walker.js';
import { withKbFixture } from './kb-fixture.js';

const CS = [
  'using System;',                                   // 0
  'using System.Collections.Generic;',               // 1
  '',                                                // 2
  'namespace Acme.Billing',                          // 3
  '{',                                               // 4
  '    public interface IInvoiceService',            // 5
  '    {',                                           // 6
  '        decimal Total(int id);',                  // 7
  '    }',                                           // 8
  '',                                                // 9
  '    public class InvoiceService : BaseService, IInvoiceService',  // 10
  '    {',                                           // 11
  '        public string Name { get; set; }',        // 12
  '',                                                // 13
  '        public decimal Total(int id)',            // 14
  '        {',                                       // 15
  '            return Helper(id);',                  // 16
  '        }',                                       // 17
  '',                                                // 18
  '        public static int Helper(int a) => a + 1;', // 19
  '    }',                                           // 20
  '',                                                // 21
  '    public struct Point { public int X; }',       // 22
  '    public enum Color { Red, Green }',            // 23
  '    public record Person(string First);',         // 24
  '}',                                               // 25
  '',
].join('\n');

const RB = [
  "require 'json'",                                  // 0
  "require_relative 'helper'",                       // 1
  '',                                                // 2
  'module Acme',                                     // 3
  '  class Invoice < Base',                          // 4
  '    def pay!(amount)',                            // 5
  '      charge(amount)',                            // 6
  '    end',                                         // 7
  '',                                                // 8
  '    def self.build(attrs)',                       // 9
  '      new(attrs)',                                // 10
  '    end',                                         // 11
  '  end',                                           // 12
  '',                                                // 13
  '  class Billing::Receipt',                        // 14
  '    def render; end',                             // 15
  '  end',                                           // 16
  'end',                                             // 17
  '',                                                // 18
  'def top_level(x)',                                // 19
  '  x',                                             // 20
  'end',                                             // 21
  '',
].join('\n');

const KT = [
  'package com.acme.billing',                        // 0
  '',                                                // 1
  'import com.acme.base.Base',                       // 2
  '',                                                // 3
  'interface Billable {',                            // 4
  '    fun total(id: Int): Int',                     // 5
  '}',                                               // 6
  '',                                                // 7
  'open class Invoice(val id: Int) : Base(), Billable {', // 8
  '    var count = 0',                               // 9
  '',                                                // 10
  '    override fun total(id: Int): Int {',          // 11
  '        return helper(id)',                       // 12
  '    }',                                           // 13
  '',                                                // 14
  '    companion object {',                          // 15
  '        fun create(): Invoice = Invoice(1)',      // 16
  '    }',                                           // 17
  '}',                                               // 18
  '',                                                // 19
  'object Registry {',                               // 20
  '    fun register(s: Billable) {}',                // 21
  '}',                                               // 22
  '',                                                // 23
  'val TOP = 5',                                     // 24
  'fun helper(a: Int): Int = a + 1',                 // 25
  '',
].join('\n');

type Want = [name: string, type: TreeSitterEntity['type'], start: number, end: number, parent?: string];
const find = (es: TreeSitterEntity[], name: string, start: number) => es.find((e) => e.name === name && e.startLine === start);

describe('C# / Ruby / Kotlin are supported languages', () => {
  it('lists the grammars and indexes the extensions', () => {
    for (const l of ['csharp', 'ruby', 'kotlin']) assert.ok(supportedLanguages().includes(l), l);
    for (const f of ['A.cs', 'a.rb', 'tasks.rake', 'A.kt', 'build.gradle.kts']) assert.equal(isSourceFile(f), true, f);
    assert.equal(langFromExt('.cs'), 'csharp');
    assert.equal(langFromExt('.rb'), 'ruby');
    assert.equal(langFromExt('.rake'), 'ruby');
    assert.equal(langFromExt('.kt'), 'kotlin');
    assert.equal(langFromExt('.kts'), 'kotlin');
  });
});

describe('parseFile: entities', () => {
  it('C#: namespace, interface, class, method, property, struct, enum, record', async () => {
    const r = await parseFile('Billing.cs', CS, 'csharp');
    assert.ok(r, 'csharp grammar loads');
    const want: Want[] = [
      ['Acme.Billing', 'module', 3, 25],
      ['IInvoiceService', 'interface', 5, 8],
      ['Total', 'method', 7, 7, 'IInvoiceService'],
      ['InvoiceService', 'class', 10, 20],
      ['Name', 'method', 12, 12, 'InvoiceService'],
      ['Total', 'method', 14, 17, 'InvoiceService'],
      ['Helper', 'method', 19, 19, 'InvoiceService'],
      ['Point', 'struct', 22, 22],
      ['Color', 'enum', 23, 23],
      ['Person', 'class', 24, 24],
    ];
    for (const [name, type, start, end, parent] of want) {
      const e = find(r.entities, name, start);
      assert.ok(e, `${name}@${start} missing from ${r.entities.map((x) => `${x.name}@${x.startLine}`)}`);
      assert.equal(e.type, type, `${name} type`);
      assert.equal(e.endLine, end, `${name} end line`);
      assert.equal(e.parent, parent, `${name} parent`);
    }
    assert.ok(r.imports.some((i) => i.source === 'System.Collections.Generic'), 'using directive');
    assert.ok(r.callSites.some((c) => c.callee === 'Helper' && c.containingEntity === 'Total'), 'call Helper from Total');
    assert.ok(r.typeReferences.some((t) => t.name === 'BaseService'), 'base type reference');
  });

  it('Ruby: module, class, instance method, def self. method, scope-resolved class', async () => {
    const r = await parseFile('invoice.rb', RB, 'ruby');
    assert.ok(r, 'ruby grammar loads');
    const want: Want[] = [
      ['Acme', 'module', 3, 17],
      ['Invoice', 'class', 4, 12],
      ['pay!', 'method', 5, 7, 'Invoice'],
      ['build', 'method', 9, 11, 'Invoice'],
      ['Receipt', 'class', 14, 16],
      ['render', 'method', 15, 15, 'Receipt'],
      ['top_level', 'function', 19, 21],
    ];
    for (const [name, type, start, end, parent] of want) {
      const e = find(r.entities, name, start);
      assert.ok(e, `${name}@${start} missing from ${r.entities.map((x) => `${x.name}@${x.startLine}`)}`);
      assert.equal(e.type, type, `${name} type`);
      assert.equal(e.endLine, end, `${name} end line`);
      assert.equal(e.parent, parent, `${name} parent`);
    }
    assert.ok(r.imports.some((i) => i.source === 'json' && !i.isRelative), 'require');
    assert.ok(r.imports.some((i) => i.source === 'helper' && i.isRelative), 'require_relative');
    assert.ok(r.callSites.some((c) => c.callee === 'charge' && c.containingEntity === 'pay!'), 'call charge from pay!');
  });

  it('Kotlin: interface, class, object, functions, members, top-level property', async () => {
    const r = await parseFile('Billing.kt', KT, 'kotlin');
    assert.ok(r, 'kotlin grammar loads');
    const want: Want[] = [
      ['Billable', 'interface', 4, 6],
      ['total', 'method', 5, 5, 'Billable'],
      ['Invoice', 'class', 8, 18],
      ['count', 'method', 9, 9, 'Invoice'],
      ['total', 'method', 11, 13, 'Invoice'],
      ['create', 'method', 16, 16, 'Invoice'],
      ['Registry', 'class', 20, 22],
      ['register', 'method', 21, 21, 'Registry'],
      ['TOP', 'const', 24, 24],
      ['helper', 'function', 25, 25],
    ];
    for (const [name, type, start, end, parent] of want) {
      const e = find(r.entities, name, start);
      assert.ok(e, `${name}@${start} missing from ${r.entities.map((x) => `${x.name}@${x.startLine}`)}`);
      assert.equal(e.type, type, `${name} type`);
      assert.equal(e.endLine, end, `${name} end line`);
      assert.equal(e.parent, parent, `${name} parent`);
    }
    assert.ok(r.imports.some((i) => i.source === 'com.acme.base.Base'), 'import');
    assert.ok(r.callSites.some((c) => c.callee === 'helper' && c.containingEntity === 'total'), 'call helper from total');
  });
});

describe('parseFile: C# using forms', () => {
  it('a using alias imports its target, not the alias', async () => {
    const r = await parseFile('A.cs', 'using Alias = System.Text;\nusing static System.Math;\nusing System;\nclass A {}\n', 'csharp');
    assert.deepEqual(r?.imports.map((i) => i.source).sort(), ['System', 'System.Math', 'System.Text']);
  });
});

describe('graph: C#, Ruby and Kotlin definitions are nodes', () => {
  it('members are contained by their type and bases are inherited', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kc-newlang-graph-'));
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src/Base.cs'), 'public class BaseService\n{\n    public int Ping() { return 1; }\n}\n');
      writeFileSync(join(root, 'src/Svc.cs'), 'public class Svc : BaseService\n{\n    public int Run() { return Ping(); }\n}\n');
      writeFileSync(join(root, 'src/base.rb'), 'class Base\n  def ping_remote\n    1\n  end\nend\n');
      writeFileSync(join(root, 'src/svc.rb'), 'class Svc < Base\n  def run\n    ping_remote(1)\n  end\nend\n');
      writeFileSync(join(root, 'src/Base.kt'), 'open class Base {\n    fun pingRemote(): Int = 1\n}\n');
      writeFileSync(join(root, 'src/Svc.kt'), 'class Svc(val id: Int) : Base() {\n    fun run(): Int = pingRemote()\n}\n');
      const g = await buildAstGraph(root, {});
      const has = (source: string, target: string, type: string): boolean =>
        g.links.some((e) => e.source === source && e.target === target && e.type === type);
      assert.equal(g.nodes.find((n) => n.id === 'src/Svc.cs::Svc.Run')?.type, 'method');
      assert.ok(has('src/Svc.cs::Svc', 'src/Svc.cs::Svc.Run', 'contains'), 'C# contains');
      assert.ok(has('src/Svc.cs::Svc', 'src/Base.cs::BaseService', 'inherits'), 'C# inherits');
      assert.ok(has('src/Svc.cs::Svc.Run', 'src/Base.cs::BaseService.Ping', 'calls'), 'C# calls');
      assert.ok(has('src/svc.rb::Svc', 'src/svc.rb::Svc.run', 'contains'), 'Ruby contains');
      assert.ok(has('src/svc.rb::Svc', 'src/base.rb::Base', 'inherits'), 'Ruby inherits');
      assert.ok(has('src/svc.rb::Svc.run', 'src/base.rb::Base.ping_remote', 'calls'), 'Ruby calls');
      assert.ok(has('src/Svc.kt::Svc', 'src/Svc.kt::Svc.run', 'contains'), 'Kotlin contains');
      assert.ok(has('src/Svc.kt::Svc', 'src/Base.kt::Base', 'inherits'), 'Kotlin inherits');
      assert.ok(has('src/Svc.kt::Svc.run', 'src/Base.kt::Base.pingRemote', 'calls'), 'Kotlin calls');
      // Names never resolve across languages: the Ruby and Kotlin `Svc` / `Base` stay apart.
      assert.ok(!has('src/svc.rb::Svc', 'src/Base.kt::Base', 'inherits'));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('chunker: entity chunks for the new languages', () => {
  it('splits C#, Ruby and Kotlin files at their definitions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kc-newlang-'));
    try {
      writeFileSync(join(root, 'Billing.cs'), CS);
      writeFileSync(join(root, 'invoice.rb'), RB);
      writeFileSync(join(root, 'Billing.kt'), KT);
      const { chunks } = await chunkRepo(root, 'repo', 'p', { maxTokens: 500 });
      const of = (file: string, name: string): CodeChunk | undefined =>
        chunks.find((c) => c.filePath === file && c.entityName === name);
      const cases: Array<[string, string, string, string | undefined]> = [
        ['Billing.cs', 'InvoiceService', 'class', undefined],
        ['Billing.cs', 'Helper', 'method', 'InvoiceService'],
        ['invoice.rb', 'Invoice', 'class', undefined],
        ['invoice.rb', 'build', 'method', 'Invoice'],
        ['Billing.kt', 'Registry', 'class', undefined],
        ['Billing.kt', 'register', 'method', 'Registry'],
      ];
      for (const [file, name, type, parent] of cases) {
        const c = of(file, name);
        assert.ok(c, `${file}: chunk for ${name}`);
        assert.equal(c.entityType, type, `${file} ${name} type`);
        assert.equal(c.parentEntity, parent, `${file} ${name} parent`);
        assert.ok(c.content.includes(name), `${file} ${name} content`);
      }
      assert.equal(chunks.find((c) => c.filePath === 'Billing.cs' && c.entityName === 'Helper')?.language, 'csharp');
      assert.equal(chunks.find((c) => c.filePath === 'invoice.rb' && c.entityName === 'build')?.language, 'ruby');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('exact-symbol search ranks the defining file first', () => {
  it('a C# method name and a Ruby method name (BM25)', async (t) => {
    await withKbFixture(t, async (f) => {
      const mention = (call: string): string => `// calls ${call}\n`;
      f.repo('shop', {
        'src/Refunds/RefundProcessor.cs': 'namespace Shop.Refunds\n{\n    public class RefundProcessor\n    {\n        public bool ExecuteSettlement(int orderId)\n        {\n            return orderId > 0;\n        }\n    }\n}\n',
        'src/Orders/OrderController.cs': `namespace Shop.Orders\n{\n    public class OrderController\n    {\n        ${mention('ExecuteSettlement once')}        public int Open(int id) { return id; }\n    }\n}\n`,
        'src/Orders/OrderMapper.cs': 'namespace Shop.Orders\n{\n    public class OrderMapper\n    {\n        public int Map(int id) { return id; }\n    }\n}\n',
        'lib/shop/ledger.rb': 'module Shop\n  class Ledger\n    def reconcile_entries(batch)\n      batch.size\n    end\n  end\nend\n',
        'lib/shop/report.rb': 'module Shop\n  class Report\n    # uses reconcile_entries\n    def render(rows)\n      rows.join(",")\n    end\n  end\nend\n',
        'lib/shop/mailer.rb': 'module Shop\n  class Mailer\n    def deliver(to)\n      to\n    end\n  end\nend\n',
      });
      await f.index();
      const cs = await f.search('ExecuteSettlement');
      assert.equal(cs[0]?.filePath, 'src/Refunds/RefundProcessor.cs', `C# top hit: ${cs.map((c) => c.filePath)}`);
      const rb = await f.search('reconcile_entries');
      assert.equal(rb[0]?.filePath, 'lib/shop/ledger.rb', `Ruby top hit: ${rb.map((c) => c.filePath)}`);
      assert.equal(rb[0]?.entityName, 'reconcile_entries');
    });
  });
});

describe('parseFile: member and declaration gaps', () => {
  it('C#: constructors, fields, events and delegates', async () => {
    const src = [
      'public delegate int TopHandler(string s);', // 0
      'class A {',                                 // 1
      '  private int _a, _b;',                     // 2
      '  public event EventHandler Changed;',      // 3
      '  public event EventHandler Raised { add {} remove {} }', // 4
      '  public delegate void Handler(int x);',    // 5
      '  public A(int x) { _a = x; }',             // 6
      '}',
      '',
    ].join('\n');
    const r = await parseFile('A.cs', src, 'csharp');
    assert.ok(r);
    const want: Want[] = [
      ['TopHandler', 'type', 0, 0],
      ['_a', 'method', 2, 2, 'A'],
      ['_b', 'method', 2, 2, 'A'],
      ['Changed', 'method', 3, 3, 'A'],
      ['Raised', 'method', 4, 4, 'A'],
      ['Handler', 'type', 5, 5],
      ['A', 'method', 6, 6, 'A'],
    ];
    for (const [name, type, start, end, parent] of want) {
      const e = find(r.entities, name, start);
      assert.ok(e, `${name}@${start} missing from ${r.entities.map((x) => `${x.name}@${x.startLine}`)}`);
      assert.equal(e.type, type, `${name} type`);
      assert.equal(e.endLine, end, `${name} end line`);
      assert.equal(e.parent, parent, `${name} parent`);
    }
  });

  it('Kotlin: typealias', async () => {
    const r = await parseFile('A.kt', 'typealias Names = List<String>\n\nclass A\n', 'kotlin');
    const e = r && find(r.entities, 'Names', 0);
    assert.ok(e, 'typealias entity');
    assert.equal(e.type, 'type');
  });

  it('Ruby: methods after private / protected, and `private def`, are not exported', async () => {
    const src = [
      'class K',            // 0
      '  def a; end',       // 1
      '  private',          // 2
      '  def b; end',       // 3
      '  def c; end',       // 4
      '  public',           // 5
      '  def d; end',       // 6
      '  protected',        // 7
      '  def e; end',       // 8
      '  private def f; end', // 9
      '  def self.g; end',  // 10
      'end',
      '',
    ].join('\n');
    const r = await parseFile('k.rb', src, 'ruby');
    assert.ok(r);
    const exported = Object.fromEntries(r.entities.map((e) => [e.name, e.isExported]));
    assert.deepEqual(exported, { K: true, a: true, b: false, c: false, d: true, e: false, f: false, g: true });
  });
});

describe('parse budget', () => {
  it('a pathological Kotlin file falls back to regex quickly, in the chunker and the graph builder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kc-budget-'));
    try {
      // One-line classes: this grammar's parse time is quadratic in them (8k lines ≈ 12 s unbounded).
      const src = Array.from({ length: 8000 }, () => 'class C { val a = 1 }').join('\n') + '\n';
      writeFileSync(join(root, 'Gen.kt'), src);
      const before = treeSitterFallbackCount();
      let t0 = Date.now();
      assert.equal(await parseFile('Gen.kt', src, 'kotlin'), null);
      assert.ok(Date.now() - t0 < 5000, `gave up in ${Date.now() - t0} ms`);
      assert.equal(treeSitterFallbackCount(), before + 1);
      t0 = Date.now();
      const { chunks } = await chunkRepo(root, 'repo', 'p', { maxTokens: 500 });
      assert.ok(chunks.length > 0, 'regex chunking still produces chunks');
      const g = await buildAstGraph(root, {});
      assert.ok(g.nodes.some((n) => n.id === 'Gen.kt'), 'the file is a graph node');
      assert.ok(Date.now() - t0 < 10000, `chunker + graph took ${Date.now() - t0} ms`);
      assert.ok(treeSitterFallbackCount() >= before + 3, 'each path counted its fallback');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('source over the size cap is not parsed', async () => {
    const before = treeSitterFallbackCount();
    const src = 'x'.repeat(2_000_001);
    assert.equal(await parseFile('huge.ts', src, 'typescript'), null);
    assert.equal(treeSitterFallbackCount(), before + 1);
    assert.ok(await parseFile('ok.ts', 'export function ok() { return 1; }\n', 'typescript'), 'normal file still parses');
  });
});

describe('graph: inheritance lists and the file cap', () => {
  it('C# / Kotlin base lists with nested generics and calls; a where clause is ignored', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kc-inherit-'));
    try {
      writeFileSync(join(root, 'Types.cs'), [
        'class Base {}', 'class IFace {}', 'class Marker {}', 'class T {}', 'class List {}',
        'class A : Base<List<T>>, IFace<Marker, T> {}',
        'class W<X> : Base where X : Marker, new() {}',
        '',
      ].join('\n'));
      writeFileSync(join(root, 'Types.kt'), [
        'open class Base', 'interface I', 'open class Other', 'class Arg',
        'class K(val x: Int) : Base(Arg()), I',
        '',
      ].join('\n'));
      const g = await buildAstGraph(root, {});
      const inherits = (from: string): string[] =>
        g.links.filter((e) => e.type === 'inherits' && e.source === from).map((e) => e.target.split('::')[1]).sort();
      assert.deepEqual(inherits('Types.cs::A'), ['Base', 'IFace']);
      assert.deepEqual(inherits('Types.cs::W'), ['Base']);
      assert.deepEqual(inherits('Types.kt::K'), ['Base', 'I']);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('over the file cap, files of the earlier languages are kept before C#, Ruby and Kotlin', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kc-cap-'));
    try {
      // Walk order is alphabetical: the new-language files come first.
      for (const f of ['a1.cs', 'a2.rb', 'a3.kt']) writeFileSync(join(root, f), 'class Q {}\n');
      writeFileSync(join(root, 'b1.go'), 'package main\n\nfunc One() {}\n');
      writeFileSync(join(root, 'b2.ts'), 'export function two() { return 2; }\n');
      const g = await buildAstGraph(root, { maxFiles: 2 });
      const modules = g.nodes.filter((n) => n.type === 'module').map((n) => n.id).sort();
      assert.deepEqual(modules, ['b1.go', 'b2.ts']);
      const all = await buildAstGraph(root, { maxFiles: 10 });
      assert.equal(all.nodes.filter((n) => n.type === 'module').length, 5, 'under the cap nothing is dropped');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
