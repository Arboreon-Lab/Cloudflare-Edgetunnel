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
  const legacy = yaml.replace('"name":"X"', '"name":"Twitter"');
  assert.ok(parse(normalizeClashExport(legacy))['proxy-groups'].some(group => group.name === 'X'));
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
  assert.deepEqual(out['proxy-groups'].map(group=>group.name),['Google','X']);
  assert.deepEqual(out['proxy-groups'][0].proxies,['one','two']);
  assert.deepEqual(out.rules,['DOMAIN-SUFFIX,gemini.google.com,Google','DOMAIN-SUFFIX,youtube.com,Google','DOMAIN-SUFFIX,x.com,X']);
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
  assert.deepEqual(result['proxy-groups'], [{ name: '节点选择', proxies: ['one'] }, { name: 'X', proxies: ['节点选择'] }]);
  assert.deepEqual(result.rules, ['DOMAIN-SUFFIX,x.com,X', 'MATCH,节点选择']);
});
