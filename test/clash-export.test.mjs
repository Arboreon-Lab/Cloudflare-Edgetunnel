import test from 'node:test';
import assert from 'node:assert/strict';
import {parse} from 'yaml';
import {normalizeClashExport} from '../lib/clash-export.mjs';
import {renderClash} from '../runtime/clash.mjs';

test('current YAML is byte-stable, and every changed profile is rechecked', () => {
  const yaml = renderClash([{ server: '192.0.2.1', name: '日本-优化-Gemini', port: 443 }],
    '9c57b843-2c9b-4173-b391-7b052eeff9be', 'qa.example');
  assert.equal(normalizeClashExport(yaml), yaml);
  assert.equal(normalizeClashExport(yaml), yaml);
  const legacy = yaml.replace('rules:\n', '  - {"name":"X","type":"select","proxies":["节点选择"]}\nrules:\n  - DOMAIN-SUFFIX,x.com,X\n');
  assert.ok(!parse(normalizeClashExport(legacy))['proxy-groups'].some(group => group.name === 'X'));
  assert.throws(() => normalizeClashExport(yaml.replace('"port":443', '"port":[')), /YAML/);
});

test('local YAML folds legacy groups without changing addresses or other fields', () => {
  const config = {
    proxies:[{name:'one',server:'192.0.2.1',type:'vless',uuid:'example'},{name:'two',server:'192.0.2.2',type:'vless',uuid:'test'}],
    'proxy-groups':[{name:'Gemini',type:'select',proxies:['one']},{name:'谷歌服务',type:'select',proxies:['two','one']},{name:'Twitter',type:'select',proxies:['one']}],
    rules:['DOMAIN-SUFFIX,gemini.google.com,Gemini','DOMAIN-SUFFIX,youtube.com,谷歌服务','DOMAIN-SUFFIX,x.com,Twitter'],
    mode:'rule',
  };
  const out=parse(normalizeClashExport(JSON.stringify(config)));
  assert.deepEqual(out.proxies,config.proxies);
  assert.equal(out.mode,config.mode);
  assert.deepEqual(out['proxy-groups'].map(group=>group.name),['Google']);
  assert.deepEqual(out['proxy-groups'][0].proxies,['one','two']);
  assert.deepEqual(out.rules,['DOMAIN-SUFFIX,gemini.google.com,Google','DOMAIN-SUFFIX,youtube.com,Google']);
});

test('legacy export removes ChatGPT and stale X candidates without removing nodes', () => {
  const profile = {
    proxies: [{ name: 'one', type: 'vless' }],
    'proxy-groups': [
      { name: '节点选择', proxies: ['one', 'ChatGPT'] },
      { name: 'ChatGPT', proxies: ['one'] },
      { name: 'Twitter', proxies: ['节点选择', 'one'] },
    ],
    rules: ['DOMAIN-SUFFIX,openai.com,ChatGPT', 'DOMAIN-SUFFIX,x.com,Twitter', 'MATCH,节点选择'],
  };
  const result = parse(normalizeClashExport(JSON.stringify(profile)));
  assert.deepEqual(result.proxies, profile.proxies);
  assert.deepEqual(result['proxy-groups'], [{ name: '节点选择', proxies: ['one'] }]);
  assert.deepEqual(result.rules, ['MATCH,节点选择']);
});

test('retired X group and its references are removed, unrelated entries survive', () => {
  const profile = { proxies: [{name:'one'}], 'proxy-groups': [
    {name:'节点选择', proxies:['one','X']}, {name:'X',proxies:['one']},
    {name:'GitHub',proxies:['X']},
  ], rules: ['DOMAIN-SUFFIX,x.com,X,no-resolve','MATCH,节点选择'] };
  const out = parse(normalizeClashExport(JSON.stringify(profile)));
  assert.deepEqual(out['proxy-groups'], [{name:'节点选择',proxies:['one']},{name:'GitHub',proxies:['节点选择']}]);
  assert.deepEqual(out.rules, ['MATCH,节点选择']);
  assert.deepEqual(out.proxies, profile.proxies);
});

test('removing the last X member cannot create a selector loop or drop the catch-all', () => {
  const profile = {
    proxies: [{ name: 'one' }, { name: 'two' }],
    'proxy-groups': [
      { name: '节点选择', proxies: ['常用', 'one'] },
      { name: '常用', proxies: ['GitHub'] },
      { name: 'GitHub', proxies: ['X'] },
      { name: 'X', proxies: ['two'] },
    ],
    rules: ['DOMAIN-SUFFIX,x.com,X', 'MATCH,X'],
  };
  const normalized = normalizeClashExport(JSON.stringify(profile));
  const out = parse(normalized);
  assert.deepEqual(out['proxy-groups'].at(-1), { name: 'GitHub', proxies: ['one', 'two'] });
  assert.deepEqual(out.rules, ['MATCH,节点选择']);
  assert.equal(normalizeClashExport(normalized), normalized);
});
