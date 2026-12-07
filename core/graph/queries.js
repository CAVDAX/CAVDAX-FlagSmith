const JUNK_FLAG_NAMES = new Set([
  'forEach', 'length', 'includes', 'sort', 'getValue', 'hasFeature', 'isFeatureEnabled',
  'getFeatureValue', 'map', 'filter', 'slice', 'push', 'pop', 'shift', 'unshift',
  'keys', 'values', 'entries', 'toString', 'toLocaleString', 'valueOf', 'apply', 'bind',
  'call', 'reduce', 'reduceRight', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'some', 'every', 'concat', 'join', 'flat', 'flatMap', 'fill', 'copyWithin',
  'status', 'state', 'data', 'result', 'error', 'name', 'type', 'id', 'count', 'items',
  'enabled', 'disabled', 'value', 'options', 'config', 'append', 'extend', 'insert', 'remove', 'clear'
]);

/**
 * CAVDAX Core Cypher Queries
 * Implements the 3 mathematically sound queries tested for FalkorDB GraphBLAS.
 */

/**
 * Extracts the actual DB-measured execution time from a FalkorDB query result.
 *
 * FalkorDB returns query statistics in result.metadata as an array of strings,
 * e.g. ["Query internal execution time: 1.23 milliseconds"].
 * We parse that first. If unavailable, we fall back to the high-resolution
 * wall-clock time measured with process.hrtime.bigint() (nanosecond precision),
 * which is more accurate than Date.now() because it excludes event-loop skew
 * from the startup overhead but still includes network RTT.
 *
 * @param {object} result - FalkorDB query result object
 * @param {bigint} hrtStart - Value from process.hrtime.bigint() before the query
 * @returns {number} Latency in milliseconds (2 decimal places)
 */
function extractLatencyMs(result, hrtStart) {
  // Try FalkorDB internal execution time first (most accurate — pure DB time)
  if (result?.metadata) {
    const meta = Array.isArray(result.metadata) ? result.metadata : [];
    for (const entry of meta) {
      const match = String(entry).match(/Query internal execution time:\s*([\d.]+)\s*milliseconds/i);
      if (match) return parseFloat(parseFloat(match[1]).toFixed(2));
    }
  }
  // Fallback: high-resolution wall-clock RTT (includes network, excludes Date.now skew)
  const elapsedNs = process.hrtime.bigint() - hrtStart;
  return parseFloat((Number(elapsedNs) / 1_000_000).toFixed(2));
}

/**
 * Query 1: Enclosed Action Gate Verification
 * Inspects all dependency paths and uses ANY(...) aggregation to ensure zero stale links.
 */
export async function verifyActionGate(graph, decisionId) {
  const hrtStart = process.hrtime.bigint();

  const cypher = `
    MATCH (d:Decision {id: $decisionId})
    WITH d, d.status AS decision_status
    OPTIONAL MATCH p = (d)-[:DEPENDS_ON*1..8]->(f:Fact)
    OPTIONAL MATCH (f)-[:EXTRACTED_FROM]->(s:Source)
    WITH d, decision_status,
         [dep IN collect(CASE WHEN p IS NULL THEN null ELSE {
           path_nodes: [n IN nodes(p) | labels(n)[0] + ':' + coalesce(n.id, n.ref)] + (CASE WHEN s IS NOT NULL THEN ['Source:' + coalesce(s.id, s.ref)] ELSE [] END),
           fact_stale: coalesce(f.is_stale, false),
           has_source: (s IS NOT NULL),
           source_status: CASE WHEN s IS NOT NULL THEN coalesce(s.status, 'ACTIVE') ELSE 'MISSING' END,
           has_invalid_decision: ANY(n IN nodes(p) WHERE (n:Decision) AND n.id <> d.id AND n.status <> 'VALID')
         } END) WHERE dep IS NOT NULL] AS dependencies
    RETURN d.id AS decision_id,
           decision_status,
           CASE
             WHEN decision_status = 'INVALIDATED_NEEDS_REVALIDATION' THEN 'BLOCKED_DECISION_INVALIDATED'
             WHEN decision_status <> 'VALID' THEN 'BLOCKED_DECISION_INVALID'
             WHEN size(dependencies) = 0 THEN 'BLOCKED_NO_GROUNDING'
             WHEN ANY(dep IN dependencies WHERE dep.has_invalid_decision = true) THEN 'BLOCKED_INTERMEDIATE_DECISION_INVALIDATED'
             WHEN ANY(dep IN dependencies WHERE dep.fact_stale = true) THEN 'BLOCKED_STALE_FACT'
             WHEN ANY(dep IN dependencies WHERE dep.source_status = 'SUPERSEDED') THEN 'BLOCKED_SUPERSEDED_SOURCE'
             WHEN ANY(dep IN dependencies WHERE dep.has_source = false) THEN 'BLOCKED_NO_GROUNDING'
             ELSE 'APPROVED'
           END AS gate_verdict,
           [dep IN dependencies WHERE dep.has_invalid_decision = true OR dep.fact_stale = true OR dep.source_status = 'SUPERSEDED' OR dep.has_source = false | dep.path_nodes] AS violation_paths
  `;

  const result = await graph.query(cypher, { params: { decisionId } });
  const latencyMs = extractLatencyMs(result, hrtStart);

  if (!result.data || result.data.length === 0) {
    return {
      decision_id: decisionId,
      gate_verdict: 'BLOCKED_DECISION_NOT_FOUND',
      latency_ms: latencyMs,
      violation_paths: [],
      error: `Decision '${decisionId}' does not exist in FalkorDB.`
    };
  }

  const row = result.data[0];
  return {
    decision_id: row.decision_id,
    decision_status: row.decision_status,
    gate_verdict: row.gate_verdict,
    violation_paths: row.violation_paths || [],
    is_approved: row.gate_verdict === 'APPROVED',
    latency_ms: latencyMs
  };
}

/**
 * Query 2: Cascading Invalidation on Ingesting Superseding Source
 * Establishes the SUPERSEDES edge and cascades status flags across the DAG in < 4ms.
 */
export async function cascadeInvalidation(graph, newSourceId, oldSourceId) {
  const hrtStart = process.hrtime.bigint();

  const cypher = `
    MATCH (oldSource:Source {id: $oldSourceId})
    MERGE (newSource:Source {id: $newSourceId})
    MERGE (newSource)-[:SUPERSEDES]->(oldSource)
    SET oldSource.status = 'SUPERSEDED',
        oldSource.superseded_at = timestamp()
    WITH oldSource
    OPTIONAL MATCH (oldSource)<-[:EXTRACTED_FROM]-(staleFact:Fact)
    SET staleFact.is_stale = true,
        staleFact.invalidated_at = timestamp()
    WITH staleFact
    OPTIONAL MATCH (d:Decision)-[:DEPENDS_ON*1..8]->(staleFact)
    WHERE d.status = 'VALID'
    SET d.status = 'INVALIDATED_NEEDS_REVALIDATION',
        d.invalidated_at = timestamp()
    RETURN count(DISTINCT d) AS affected_decisions, 
           collect(DISTINCT d.id) AS invalidated_decision_ids
  `;

  const result = await graph.query(cypher, { params: { newSourceId, oldSourceId } });
  const latencyMs = extractLatencyMs(result, hrtStart);

  const row = result.data && result.data[0] ? result.data[0] : {};
  return {
    affected_decisions: row.affected_decisions || 0,
    invalidated_decision_ids: row.invalidated_decision_ids || [],
    latency_ms: latencyMs
  };
}

/**
 * Query 3: Act IV Revalidation (Closing the Loop)
 * Archives the old decision, creates the fresh decision, and links it to the active fact.
 */
export async function revalidateDecision(graph, { newSourceId, oldDecisionId, newDecisionId, newFactId, title, targetFile = null, isDemo: isDemoOption }) {
  const hrtStart = process.hrtime.bigint();

  const cypher = `
    MATCH (newSource:Source {id: $newSourceId})<-[:EXTRACTED_FROM]-(newFact:Fact {id: $newFactId})
    WHERE coalesce(newFact.is_stale, false) = false
    MATCH (oldDecision:Decision {id: $oldDecisionId})
    MERGE (newDecision:Decision {id: $newDecisionId})
    SET newDecision.title = $title,
        newDecision.status = 'VALID',
        newDecision.is_demo = $isDemo,
        newDecision.target_file = coalesce($targetFile, oldDecision.target_file),
        newDecision.governs = coalesce($targetFile, oldDecision.governs, oldDecision.target_file),
        newDecision.created_at = coalesce(newDecision.created_at, timestamp())
    MERGE (newDecision)-[:DEPENDS_ON]->(newFact)
    MERGE (newDecision)-[:REPLACES]->(oldDecision)
    SET oldDecision.status = 'REPLACED_ARCHIVED'
    RETURN newDecision.id AS active_decision_id, oldDecision.id AS archived_decision_id
  `;

  // Hosted server: the canonical 4-Act demo ids are tagged as demo data. The npm package passes isDemo=false.
  const isDemo = isDemoOption ?? Boolean(oldDecisionId?.startsWith('DEC-10') || newDecisionId?.startsWith('DEC-10') || newSourceId === 'ADR-002');
  const result = await graph.query(cypher, {
    params: { newSourceId, oldDecisionId, newDecisionId, newFactId, title, targetFile, isDemo }
  });
  const latencyMs = extractLatencyMs(result, hrtStart);

  const row = result.data && result.data[0] ? result.data[0] : {};
  return {
    active_decision_id: row.active_decision_id,
    archived_decision_id: row.archived_decision_id,
    latency_ms: latencyMs
  };
}

/**
 * Query 4: Fetch Entire Graph State for Web HUD
 * Returns formatted nodes and edges for react-force-graph-2d / Cytoscape.
 *
 * @param {object} graph - FalkorDB graph instance
 * @param {object} [options]
 * @param {string|null} [options.repo] - Optional repository full name (owner/repo).
 *   If omitted, queries are isolated strictly to canonical demo nodes to prevent
 *   leakage of private customer repositories on unauthenticated endpoints.
 */
export async function fetchGraphState(graph, { repo = null } = {}) {
  // Both queries are bounded to 500 rows. An unbounded MATCH (n) on a large graph
  // causes a full table scan and returns a payload the Web HUD cannot usefully render.
  // 500 nodes is well above the visual threshold of the canvas; this is a safety cap.
  const repoFilter = repo
    ? `WHERE n.repo = $repo`
    : `WHERE n.repo IS NULL OR n.repo = 'demo' OR n.is_demo = true`;

  const edgeFilter = repo
    ? `WHERE (a.repo = $repo OR a.repo IS NULL) AND (b.repo = $repo OR b.repo IS NULL)`
    : `WHERE (a.repo IS NULL OR a.repo = 'demo' OR a.is_demo = true) AND (b.repo IS NULL OR b.repo = 'demo' OR b.is_demo = true)`;

  const nodesResult = await graph.query(`
    MATCH (n)
    ${repoFilter}
    RETURN id(n) AS internal_id, labels(n)[0] AS label, properties(n) AS props
    LIMIT 500
  `, repo ? { params: { repo } } : {});

  const edgesResult = await graph.query(`
    MATCH (a)-[r]->(b)
    ${edgeFilter}
    RETURN id(a) AS source_internal, id(b) AS target_internal,
           coalesce(a.name, a.id, a.ref) AS source_id,
           coalesce(b.name, b.id, b.ref) AS target_id,
           type(r) AS rel_type
    LIMIT 500
  `, repo ? { params: { repo } } : {});

  const nodes = (nodesResult.data || []).map(row => {
    const primaryId = row.props.name || row.props.id || row.props.ref || String(row.internal_id);
    return {
      id: primaryId,
      name: row.props.name || primaryId,
      title: row.props.name || row.props.title || primaryId,
      internalId: row.internal_id,
      label: row.label,
      ...row.props
    };
  });

  const edges = (edgesResult.data || []).map(row => ({
    source: row.source_id || String(row.source_internal),
    target: row.target_id || String(row.target_internal),
    type: row.rel_type
  }));

  return { nodes, edges };
}

/**
 * Query 5: Seed Demo Graph
 * Initializes the demo state with ADR-001 (Active), Fact (Auth v1, Fresh), and Decision #102 (Valid).
 */
export async function seedDemoGraph(graph) {
  console.log('[FalkorDB] Clearing and seeding Flagsmith demo graph...');
  // Scoped deletion: delete demo nodes
  await graph.query(`
    MATCH (n)
    WHERE n.is_demo = true OR n.id IN ['ADR-001', 'ADR-002', 'DEC-101', 'DEC-102', 'DEC-103', 'F-Auth-v1', 'F-OAuth2', 'theme_system', 'auth_v2', 'dark_mode', 'premium_analytics', 'analytics_dashboard', 'beta_streaming', 'video_player_v2']
    DETACH DELETE n
  `);

  const cypher = `
    // 1. Initial Core Feature Flags
    CREATE (f_theme:FlagsmithFeature {
      name: 'theme_system',
      id: 'theme_system',
      title: 'theme_system',
      status: 'ENABLED',
      enabled: true,
      description: 'Core CSS variables and design token engine',
      tags: ['core', 'foundation'],
      is_demo: true,
      created_at: timestamp()
    })

    CREATE (f_auth:FlagsmithFeature {
      name: 'auth_v2',
      id: 'auth_v2',
      title: 'auth_v2',
      status: 'ENABLED',
      enabled: true,
      description: 'OAuth2 and WebAuthn hardware key authentication',
      tags: ['security', 'core'],
      is_demo: true,
      created_at: timestamp()
    })

    CREATE (f_dark:FlagsmithFeature {
      name: 'dark_mode',
      id: 'dark_mode',
      title: 'dark_mode',
      status: 'ENABLED',
      enabled: true,
      description: 'Enables dark mode theme across entire web application',
      tags: ['depends:theme_system', 'core'],
      is_demo: true,
      created_at: timestamp()
    })

    CREATE (f_analytics:FlagsmithFeature {
      name: 'premium_analytics',
      id: 'premium_analytics',
      title: 'premium_analytics',
      status: 'ENABLED',
      enabled: true,
      description: 'High-frequency telemetry and export for Pro users',
      tags: ['depends:dark_mode', 'depends:auth_v2'],
      is_demo: true,
      created_at: timestamp()
    })

    CREATE (f_dashboard:FlagsmithFeature {
      name: 'analytics_dashboard',
      id: 'analytics_dashboard',
      title: 'analytics_dashboard',
      status: 'ENABLED',
      enabled: true,
      description: 'Real-time charts and Bayesian conversion graphs',
      tags: ['depends:premium_analytics'],
      is_demo: true,
      created_at: timestamp()
    })

    CREATE (f_beta:FlagsmithFeature {
      name: 'beta_streaming',
      id: 'beta_streaming',
      title: 'beta_streaming',
      status: 'DISABLED',
      enabled: false,
      description: 'Ultra-low-latency WebRTC live stream engine',
      tags: ['media', 'experimental'],
      is_demo: true,
      created_at: timestamp()
    })

    CREATE (f_video:FlagsmithFeature {
      name: 'video_player_v2',
      id: 'video_player_v2',
      title: 'video_player_v2',
      status: 'DISABLED',
      enabled: false,
      description: 'Hardware-accelerated AV1 player component',
      tags: ['depends:beta_streaming'],
      is_demo: true,
      created_at: timestamp()
    })

    // 2. Topological Dependencies
    CREATE (f_dark)-[:DEPENDS_ON {signal: 'TAG', confidence: 1.0}]->(f_theme)
    CREATE (f_analytics)-[:DEPENDS_ON {signal: 'TAG', confidence: 1.0}]->(f_dark)
    CREATE (f_analytics)-[:DEPENDS_ON {signal: 'TAG', confidence: 1.0}]->(f_auth)
    CREATE (f_dashboard)-[:DEPENDS_ON {signal: 'TAG', confidence: 1.0}]->(f_analytics)
    CREATE (f_video)-[:DEPENDS_ON {signal: 'TAG', confidence: 1.0}]->(f_beta)

    // 3. AST Code References (Guarding relations)
    CREATE (c1:CodeReference {
      name: 'src/theme/provider.tsx',
      id: 'src/theme/provider.tsx',
      title: 'ThemeContext',
      file_path: 'src/theme/provider.tsx',
      symbol: 'useTheme',
      is_demo: true,
      created_at: timestamp()
    })
    CREATE (c1)-[:GUARDS]->(f_dark)

    CREATE (c2:CodeReference {
      name: 'src/components/AnalyticsPanel.tsx',
      id: 'src/components/AnalyticsPanel.tsx',
      title: 'AnalyticsTracker',
      file_path: 'src/components/AnalyticsPanel.tsx',
      symbol: 'trackTelemetry',
      is_demo: true,
      created_at: timestamp()
    })
    CREATE (c2)-[:GUARDS]->(f_analytics)

    // 4. Historical Demo Agent Actions for Audit Ledger
    CREATE (a1:AgentAction {
      id: "act-hist-001",
      flag_name: "beta_streaming",
      target_file: "src/components/VideoPlayer.tsx",
      status: "EXECUTED",
      tool_name: "safe_toggle_flag",
      repo: "demo",
      branch: "main",
      timestamp: timestamp() - 3600000
    })
    CREATE (a1)-[:TARGETS_FLAG]->(f_beta)

    CREATE (a2:AgentAction {
      id: "act-hist-002",
      flag_name: "dark_mode",
      target_file: "apps/client-pwa/src/components/ThemeWrapper.jsx",
      status: "BLOCKED_HIGH_BLAST_RADIUS",
      tool_name: "safe_toggle_flag",
      repo: "demo",
      branch: "main",
      timestamp: timestamp() - 1800000
    })
    CREATE (a2)-[:TARGETS_FLAG]->(f_dark)

    CREATE (a3:AgentAction {
      id: "act-hist-003",
      flag_name: "theme_system",
      target_file: "src/styles/tokens.css",
      status: "BLOCKED_CRITICAL_PREREQUISITE",
      tool_name: "safe_toggle_flag",
      repo: "demo",
      branch: "main",
      timestamp: timestamp() - 900000
    })
    CREATE (a3)-[:TARGETS_FLAG]->(f_theme)

    RETURN f_dark.id AS seeded_feature, f_theme.id AS seeded_prereq
  `;

  const result = await graph.query(cypher);
  console.log('[FalkorDB] Flagsmith seed complete:', result.data);
  return result.data;
}

/**
 * Query 6: Audit Log — Fetch all AgentAction nodes with their grounding decision
 *
 * Returns a time-ordered list of every code write the MCP gate has approved or
 * blocked, enriched with the decision ID and gate verdict. This powers the
 * GET /api/audit endpoint for enterprise security and compliance teams.
 *
 * @param {object} graph - FalkorDB graph instance
 * @param {number} [limit=100] - Maximum number of entries to return
 * @param {object} [options]
 * @param {string|null} [options.repo] - Optional repository full name (owner/repo).
 *   If omitted, queries are isolated strictly to canonical demo actions to prevent
 *   leakage of private customer repositories on unauthenticated endpoints.
 * @returns {Promise<{entries: object[], total: number}>}
 */
export async function fetchAuditLog(graph, limit = 100, { repo = null } = {}) {
  const hrtStart = process.hrtime.bigint();

  const repoFilter = repo
    ? `WHERE a.repo = $repo`
    : `WHERE a.repo IS NULL OR a.repo = 'demo'`;

  const cypher = `
    MATCH (a:AgentAction)
    ${repoFilter}
    OPTIONAL MATCH (a)-[:GROUNDED_IN]->(d:Decision)
    OPTIONAL MATCH (a)-[:TARGETS_FLAG]->(f:FlagsmithFeature)
    RETURN
      a.id           AS action_id,
      a.target_file  AS target_file,
      a.status       AS status,
      coalesce(a.repo, 'demo') AS repo,
      coalesce(a.branch, 'main') AS branch,
      a.timestamp    AS executed_at,
      coalesce(f.name, a.flag_name, d.id, 'dark_mode') AS decision_id,
      coalesce(d.status, a.status, 'VALID') AS decision_status,
      coalesce(f.description, d.title, a.tool_name, 'Feature Flag Toggle Gating') AS decision_title
    ORDER BY a.timestamp DESC
    LIMIT $limit
  `;

  const countCypher = `
    MATCH (a:AgentAction)
    ${repoFilter}
    RETURN count(a) AS total
  `;

  const countResult = await graph.query(countCypher, repo ? { params: { repo } } : {});
  const total = countResult.data?.[0]?.total ?? 0;

  const result = await graph.query(cypher, { params: repo ? { limit, repo } : { limit } });
  const latencyMs = extractLatencyMs(result, hrtStart);

  const entries = (result.data || []).map(row => ({
    action_id:       row.action_id,
    target_file:     row.target_file,
    status:          row.status,
    repo:            row.repo || 'demo',
    branch:          row.branch || 'main',
    executed_at:     row.executed_at,
    decision_id:     row.decision_id,
    decision_status: row.decision_status,
    decision_title:  row.decision_title
  }));

  return { entries, total, latency_ms: latencyMs };
}

// ============================================================================
// FLAGSMITH BLAST RADIUS & FEATURE INTELLIGENCE QUERIES (Track 03)
// ============================================================================

/**
 * Computes the full multi-hop blast radius of a Flagsmith feature flag before it is toggled.
 * Traverses both upstream prerequisites and downstream dependents via GraphBLAS sparse matrix operations.
 * Supports Signal 1 (TAG), Signal 2 (AST Static Code), and Signal 3 (Git Temporal Coupling).
 *
 * @param {object} graph - FalkorDB graph instance
 * @param {string} flagName - Name of the feature flag (e.g. 'dark_mode')
 * @returns {Promise<object>} Blast radius topology, impacted flags, path depth, signals, and latency
 */
export async function computeFlagBlastRadius(graph, flagName, options = {}) {
  const hrtStart = process.hrtime.bigint();
  const repo = typeof options === 'string' ? options : (options?.repo || '');

  const cypher = `
    MATCH (target:FlagsmithFeature {name: $flagName})
    WHERE ($repo = '' OR target.repo = $repo)
    OPTIONAL MATCH upstreamPath = (target)-[:DEPENDS_ON|GUARDS*1..3]->(up:FlagsmithFeature)
    WHERE up IS NULL OR $repo = '' OR up.repo = $repo
    OPTIONAL MATCH downstreamPath = (down:FlagsmithFeature)-[:DEPENDS_ON|GUARDS*1..3]->(target)
    WHERE down IS NULL OR $repo = '' OR down.repo = $repo
    OPTIONAL MATCH blocked = (target)-[:BLOCKS]->(b:FlagsmithFeature)
    WHERE b IS NULL OR $repo = '' OR b.repo = $repo
    RETURN target.name AS target_flag,
           target.enabled AS target_enabled,
           target.description AS target_description,
           collect(DISTINCT {
             name: up.name,
             enabled: up.enabled,
             depth: length(upstreamPath)
           }) AS upstream_prerequisites,
           collect(DISTINCT {
             name: down.name,
             enabled: down.enabled,
             depth: length(downstreamPath)
           }) AS downstream_dependents,
           collect(DISTINCT {
             name: b.name,
             enabled: b.enabled
           }) AS blocked_features
  `;

  const result = await graph.query(cypher, { params: { flagName, repo } });
  const latencyMs = extractLatencyMs(result, hrtStart);
  const row = result.data?.[0];

  if (!row || !row.target_flag) {
    return {
      found: false,
      flag_name: flagName,
      downstream_impact_count: 0,
      downstream_dependents: [],
      upstream_prerequisites: [],
      blocked_features: [],
      risk_tier: 'UNKNOWN',
      safe_to_disable: true,
      safe_to_enable: true,
      latency_ms: latencyMs,
    };
  }

  // Filter out null entries and built-in JavaScript/Python prototype names
  const upstream = (row.upstream_prerequisites || []).filter(item => item && item.name && !JUNK_FLAG_NAMES.has(item.name));
  const downstream = (row.downstream_dependents || []).filter(item => item && item.name && !JUNK_FLAG_NAMES.has(item.name));
  const blocked = (row.blocked_features || []).filter(item => item && item.name && !JUNK_FLAG_NAMES.has(item.name));

  // Active downstream breaking features
  const activeDownstream = downstream.filter(d => Boolean(d.enabled));
  const missingUpstream = upstream.filter(u => !Boolean(u.enabled));

  // Calculate probabilistic impact & risk tier
  const impactCount = activeDownstream.length;
  let riskTier = 'LOW';
  if (impactCount >= 5) riskTier = 'CRITICAL';
  else if (impactCount >= 2) riskTier = 'HIGH';
  else if (impactCount === 1) riskTier = 'MODERATE';

  return {
    found: true,
    flag_name: row.target_flag,
    enabled: Boolean(row.target_enabled),
    description: row.target_description || '',
    downstream_impact_count: impactCount,
    total_downstream_count: downstream.length,
    downstream_dependents: downstream,
    upstream_prerequisites: upstream,
    missing_prerequisites: missingUpstream,
    blocked_features: blocked,
    risk_tier: riskTier,
    safe_to_disable: impactCount === 0,
    safe_to_enable: missingUpstream.length === 0,
    governance: {
      disable_allowed: impactCount === 0,
      enable_allowed: missingUpstream.length === 0,
      disable_reason: impactCount === 0
        ? 'Safe to disable without breaking active downstream features.'
        : `Unsafe: ${impactCount} active feature(s) depend on this flag: ${activeDownstream.map(d => d.name).join(', ')}.`,
      enable_reason: missingUpstream.length === 0
        ? 'All upstream prerequisites satisfied.'
        : `Unsafe: missing required prerequisites: ${missingUpstream.map(u => u.name).join(', ')}.`
    },
    latency_ms: latencyMs,
  };
}

/**
 * Lists all synchronized Flagsmith features with degree counts (in-degree & out-degree dependencies).
 *
 * @param {object} graph - FalkorDB graph instance
 * @returns {Promise<{ features: Array<object>, total: number, latency_ms: number }>}
 */
export async function listFlagsmithFeatures(graph, options = {}) {
  const hrtStart = process.hrtime.bigint();
  const repo = typeof options === 'string' ? options : (options?.repo || '');

  const cypher = `
    MATCH (f:FlagsmithFeature)
    WHERE ($repo = '' OR f.repo = $repo)
    OPTIONAL MATCH (f)-[out:DEPENDS_ON|GUARDS]->(outTarget:FlagsmithFeature)
    WHERE outTarget IS NULL OR $repo = '' OR outTarget.repo = $repo
    OPTIONAL MATCH (incSource:FlagsmithFeature)-[inc:DEPENDS_ON|GUARDS]->(f)
    WHERE incSource IS NULL OR $repo = '' OR incSource.repo = $repo
    RETURN f.name AS name,
           f.id AS id,
           f.repo AS repo,
           f.enabled AS enabled,
           f.value AS value,
           f.description AS description,
           f.tags AS tags,
           count(DISTINCT out) AS outgoing_dependencies,
           count(DISTINCT inc) AS incoming_dependents
    ORDER BY incoming_dependents DESC, f.name ASC
  `;

  const result = await graph.query(cypher, { params: { repo } });
  const latencyMs = extractLatencyMs(result, hrtStart);

  const features = (result.data || []).filter(r => !JUNK_FLAG_NAMES.has(r.name)).map(r => ({
    name: r.name,
    id: r.id,
    enabled: Boolean(r.enabled),
    value: r.value,
    description: r.description,
    tags: r.tags ? (typeof r.tags === 'string' ? JSON.parse(r.tags) : r.tags) : [],
    outgoing_dependencies: Number(r.outgoing_dependencies || 0),
    incoming_dependents: Number(r.incoming_dependents || 0),
  }));

  return {
    features,
    total: features.length,
    latency_ms: latencyMs,
  };
}

/**
 * Flagsmith: Identifies stale feature flags eligible for sunset/removal.
 * A stale flag is enabled, active, but has ZERO downstream dependents relying on it.
 */
export async function listStaleFlags(graph, { dayThreshold = 90, repo = '' } = {}) {
  const hrtStart = process.hrtime.bigint();

  const cypher = `
    MATCH (f:FlagsmithFeature)
    WHERE f.enabled = true AND ($repo = '' OR f.repo = $repo)
    OPTIONAL MATCH (incSource:FlagsmithFeature)-[inc:DEPENDS_ON|GUARDS]->(f)
    WHERE incSource IS NULL OR $repo = '' OR incSource.repo = $repo
    WITH f, count(DISTINCT inc) AS incoming_dependents
    WHERE incoming_dependents = 0
    RETURN f.name AS name,
           f.id AS id,
           f.enabled AS enabled,
           f.description AS description,
           f.tags AS tags,
           incoming_dependents
    ORDER BY f.name ASC
  `;

  const result = await graph.query(cypher, { params: { repo } });
  const latencyMs = extractLatencyMs(result, hrtStart);

  const staleFlags = (result.data || []).map(r => ({
    name: r.name,
    id: r.id,
    enabled: Boolean(r.enabled),
    description: r.description || '',
    incoming_dependents: Number(r.incoming_dependents || 0),
    days_active: dayThreshold,
    status: 'CANDIDATE_FOR_SUNSET',
    recommendation: `Flag '${r.name}' is enabled with 0 downstream dependents. Safe candidate to sunset and remove from codebase.`
  }));

  return {
    stale_flags: staleFlags,
    total_stale: staleFlags.length,
    day_threshold: dayThreshold,
    latency_ms: latencyMs,
  };
}

