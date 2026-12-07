import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FlagsmithClient } from '../../../core/ingestion/flagsmithClient.js';
import {
  computeFlagBlastRadius,
  listFlagsmithFeatures,
  listStaleFlags,
} from '../../../core/graph/queries.js';
import { CavdaxMcpServer } from '../../../core/mcp/server.js';
import { scanGithubRepoFlags, ingestRepoFlagScan } from '../repoFlagScan.js';

describe('Flagsmith Per-Repo Scoping & Fail-Closed Governance', () => {
  test('FlagsmithClient.syncToGraph stamps repo onto FlagsmithFeature nodes and dependency edges', async () => {
    const calls = [];
    const mockGraph = {
      query: async (cypher, opts = {}) => {
        calls.push({ cypher, params: opts.params || {} });
        return { data: [] };
      },
    };

    const client = new FlagsmithClient({ apiUrl: 'http://localhost:8000/api/v1' });
    const res = await client.syncToGraph(mockGraph, {
      repo: 'acme/web',
      features: [
        { name: 'dark_mode', id: '1', enabled: true, tags: ['depends:theme_system'] },
        { name: 'theme_system', id: '2', enabled: true, tags: [] },
      ],
    });

    assert.equal(res.featuresIngested, 2);
    assert.equal(res.dependenciesIngested, 1);
    assert.ok(calls.length >= 3);
    for (const call of calls) {
      assert.equal(call.params.repo, 'acme/web', `Expected repo param 'acme/web' on query: ${call.cypher}`);
      assert.ok(call.cypher.includes('repo: $repo'), `Expected repo: $repo in Cypher: ${call.cypher}`);
    }
  });

  test('FlagsmithClient.syncToGraph returns zero ingested without fake fallback when unconfigured', async () => {
    const calls = [];
    const mockGraph = {
      query: async (cypher, opts = {}) => {
        calls.push({ cypher, params: opts.params || {} });
        return { data: [] };
      },
    };

    const client = new FlagsmithClient({ apiUrl: 'http://localhost:8000/api/v1', environmentKey: '', managementKey: '' });
    const res = await client.syncToGraph(mockGraph, { repo: 'acme/web' });

    assert.equal(res.featuresIngested, 0);
    assert.equal(res.dependenciesIngested, 0);
    assert.equal(calls.length, 0);
  });

  test('listFlagsmithFeatures passes repo param and filters by repo in Cypher', async () => {
    let captured = null;
    const mockGraph = {
      query: async (cypher, opts = {}) => {
        captured = { cypher, params: opts.params || {} };
        return { data: [] };
      },
    };

    await listFlagsmithFeatures(mockGraph, { repo: 'acme/web' });
    assert.ok(captured, 'Expected graph.query to be called');
    assert.equal(captured.params.repo, 'acme/web');
    assert.ok(captured.cypher.includes('$repo'), 'Expected $repo filter in Cypher');
  });

  test('computeFlagBlastRadius passes repo param and scopes Cypher to repo', async () => {
    let captured = null;
    const mockGraph = {
      query: async (cypher, opts = {}) => {
        captured = { cypher, params: opts.params || {} };
        return { data: [] };
      },
    };

    const report = await computeFlagBlastRadius(mockGraph, 'dark_mode', { repo: 'acme/web' });
    assert.equal(report.found, false);
    assert.ok(captured, 'Expected graph.query to be called');
    assert.equal(captured.params.repo, 'acme/web');
    assert.ok(captured.cypher.includes('$repo'), 'Expected $repo filter in Cypher');
  });

  test('listStaleFlags passes repo param and scopes Cypher to repo', async () => {
    let captured = null;
    const mockGraph = {
      query: async (cypher, opts = {}) => {
        captured = { cypher, params: opts.params || {} };
        return { data: [] };
      },
    };

    await listStaleFlags(mockGraph, { dayThreshold: 90, repo: 'acme/web' });
    assert.ok(captured, 'Expected graph.query to be called');
    assert.equal(captured.params.repo, 'acme/web');
    assert.ok(captured.cypher.includes('$repo'), 'Expected $repo filter in Cypher');
  });

  test('MCP safe_toggle_flag fails closed when flag is not found in target repo', async () => {
    const queries = [];
    const mockGraph = {
      query: async (cypher, opts = {}) => {
        queries.push({ cypher, params: opts.params || {} });
        return { data: [] };
      },
    };

    const mcp = new CavdaxMcpServer(mockGraph);
    const res = await mcp.handleToolCall('safe_toggle_flag', {
      flag_name: 'dark_mode',
      enabled: false,
      repo: 'acme/web',
    });

    assert.equal(res.isError, true);
    assert.equal(res.gate_verdict, 'FLAG_NOT_IN_REPO');
    assert.ok(!queries.some(q => q.cypher.includes('SET f.enabled')), 'Must not execute SET when flag is missing from repo');
  });

  test('scanGithubRepoFlags scans supported JS files and extracts nested GUARDS dependencies', async () => {
    const sampleCode = `
      function checkout(order) {
        if (flagsmith.hasFeature('checkout_flow')) {
          if (flagsmith.hasFeature('payment_v2')) {
            return processOrder(order);
          }
        }
      }
    `;
    const mockFetch = async (url) => {
      if (url.includes('/git/trees/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            truncated: false,
            tree: [
              { path: 'src/checkout.js', type: 'blob', size: sampleCode.length },
              { path: 'node_modules/pkg/index.js', type: 'blob', size: 100 },
              { path: 'README.md', type: 'blob', size: 50 },
            ],
          }),
        };
      }
      if (url.includes('/contents/src/checkout.js')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            encoding: 'base64',
            content: Buffer.from(sampleCode, 'utf8').toString('base64'),
          }),
        };
      }
      return { ok: false, status: 404, text: async () => 'Not Found' };
    };

    const result = await scanGithubRepoFlags({
      token: 'ghp_test',
      owner: 'acme',
      repo: 'web',
      branch: 'main',
      fetchImpl: mockFetch,
    });

    assert.equal(result.filesScanned, 1);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.flags.sort(), ['checkout_flow', 'payment_v2']);
    assert.equal(result.dependencies.length, 1);
    assert.equal(result.dependencies[0].sourceFlag, 'checkout_flow');
    assert.equal(result.dependencies[0].targetFlag, 'payment_v2');
    assert.equal(result.dependencies[0].relationship, 'GUARDS');
  });

  test('ingestRepoFlagScan writes repo-scoped FlagsmithFeature nodes without overwriting enabled', async () => {
    const calls = [];
    const mockGraph = {
      query: async (cypher, opts = {}) => {
        calls.push({ cypher, params: opts.params || {} });
        return { data: [] };
      },
    };

    const count = await ingestRepoFlagScan(mockGraph, 'acme/web', {
      flags: ['checkout_flow', 'payment_v2'],
      dependencies: [
        {
          sourceFlag: 'checkout_flow',
          targetFlag: 'payment_v2',
          relationship: 'GUARDS',
          confidence: 0.85,
          signal: 'AST_STATIC',
          file: 'src/checkout.js',
        },
      ],
    });

    assert.equal(count.featuresIngested, 2);
    assert.equal(count.dependenciesIngested, 1);
    assert.ok(calls.some(c => c.cypher.includes('repo: $repo') && c.params.repo === 'acme/web'));
    assert.ok(calls.some(c => c.cypher.includes('ON CREATE SET') && c.cypher.includes('f.enabled = false')));
    assert.ok(calls.every(c => !/^\s*SET\s+f\.enabled\s*=/m.test(c.cypher)));
  });
});
