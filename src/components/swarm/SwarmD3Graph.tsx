/**
 * SwarmD3Graph — D3-based force-directed visualization of the Swarm Topology.
 *
 * Renders active swarm agents as nodes and their communication & dependency
 * flow as animated links with flowing energy particles in real time.
 * Supports drag-to-rearrange, smooth pan/zoom, node inspection, and live status halos.
 */
import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react';
import * as d3 from 'd3';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { EASE_OUT } from '../../lib/motion';
import {
  ZoomIn,
  ZoomOut,
  Maximize2,
  Play,
  Pause,
  Bot,
  Sparkles,
  CheckCircle2,
  Loader2,
  AlertCircle,
  Database,
  ArrowRight,
  Info
} from 'lucide-react';
import { useAppStore } from '../../store';
import type { TaskStatus } from '../../types/swarm/task-graph';
import type { AgentStatus } from '../../types/swarm/agent';

export interface GraphNode extends d3.SimulationNodeDatum {
  id: string;
  label: string;
  role: string;
  type: 'orchestrator' | 'agent' | 'blackboard' | 'subagent';
  status: TaskStatus | AgentStatus | 'idle';
  depth: number;
  instruction?: string;
  result?: string;
  tokens?: number;
  assignedAgentId?: string;
}

export interface GraphLink extends d3.SimulationLinkDatum<GraphNode> {
  id: string;
  source: string | GraphNode;
  target: string | GraphNode;
  kind: 'depends_on' | 'spawned' | 'orchestrates' | 'blackboard';
  active?: boolean;
}

const ROLE_COLORS: Record<string, { fill: string; stroke: string; glow: string; text: string }> = {
  orchestrator: { fill: '#6366f1', stroke: '#818cf8', glow: 'rgba(99, 102, 241, 0.45)', text: '#e0e7ff' },
  blackboard: { fill: '#0d9488', stroke: '#14b8a6', glow: 'rgba(20, 184, 166, 0.45)', text: '#ccfbf1' },
  researcher: { fill: '#0284c7', stroke: '#38bdf8', glow: 'rgba(56, 189, 248, 0.45)', text: '#e0f2fe' },
  coder: { fill: '#8b5cf6', stroke: '#a78bfa', glow: 'rgba(139, 92, 246, 0.45)', text: '#ede9fe' },
  verifier: { fill: '#d97706', stroke: '#fbbf24', glow: 'rgba(245, 158, 11, 0.45)', text: '#fef3c7' },
  default: { fill: '#3b82f6', stroke: '#60a5fa', glow: 'rgba(59, 130, 246, 0.45)', text: '#dbeafe' },
};

function getRoleColor(role: string, type: GraphNode['type']) {
  if (type === 'orchestrator') return ROLE_COLORS.orchestrator;
  if (type === 'blackboard') return ROLE_COLORS.blackboard;
  const lower = role.toLowerCase();
  if (lower.includes('research') || lower.includes('search') || lower.includes('web')) return ROLE_COLORS.researcher;
  if (lower.includes('code') || lower.includes('dev') || lower.includes('crit')) return ROLE_COLORS.coder;
  if (lower.includes('verif') || lower.includes('review') || lower.includes('eval')) return ROLE_COLORS.verifier;
  return ROLE_COLORS.default;
}

export function SwarmD3Graph(): JSX.Element {
  const reducedMotion = useReducedMotion();
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  // Store state
  const graph = useAppStore((s) => s.graph);
  const nodeStatus = useAppStore((s) => s.nodeStatus);
  const nodeResults = useAppStore((s) => s.nodeResults);
  const agentStatus = useAppStore((s) => s.agentStatus);
  const blackboard = useAppStore((s) => s.blackboard);
  const messages = useAppStore((s) => s.messages);
  const running = useAppStore((s) => s.running);
  const cost = useAppStore((s) => s.cost);

  // Local controls
  const [particlesActive, setParticlesActive] = useState(true);
  const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null);
  const [dimensions, setDimensions] = useState({ width: 440, height: 360 });

  // Store simulation & zoom refs across renders
  const simulationRef = useRef<d3.Simulation<GraphNode, GraphLink> | null>(null);
  const zoomBehaviorRef = useRef<d3.ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const gRef = useRef<SVGGElement | null>(null);

  // ResizeObserver for responsive width & height
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          setDimensions({
            width: Math.floor(width),
            height: Math.floor(height) || 360,
          });
        }
      }
    });

    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Compute graph nodes and links from store
  const { nodesData, linksData } = useMemo(() => {
    const rawNodes = graph?.nodes ?? [];
    const rawEdges = graph?.edges ?? [];
    const hasBlackboard = Object.keys(blackboard || {}).length > 0;

    const nodes: GraphNode[] = [];
    const links: GraphLink[] = [];

    // Always create a central Lead / Orchestrator node
    const orchNode: GraphNode = {
      id: '__orchestrator__',
      label: 'Swarm Lead',
      role: 'Coordinator & Planner',
      type: 'orchestrator',
      status: running ? 'running' : 'idle',
      depth: 0,
      instruction: 'Decomposes root goal, orchestrates parallel specialists, and synthesizes output.',
    };
    nodes.push(orchNode);

    // If blackboard has entries or we have nodes, add a shared Blackboard node
    if (hasBlackboard || rawNodes.length > 0) {
      const bbCount = Object.keys(blackboard || {}).length;
      nodes.push({
        id: '__blackboard__',
        label: 'Blackboard',
        role: 'Shared Context Bus',
        type: 'blackboard',
        status: bbCount > 0 ? 'done' : 'idle',
        depth: 0,
        instruction: `${bbCount} shared artifact${bbCount === 1 ? '' : 's'} available to all agents.`,
      });

      links.push({
        id: 'orch-to-bb',
        source: '__orchestrator__',
        target: '__blackboard__',
        kind: 'blackboard',
        active: running,
      });
    }

    if (rawNodes.length === 0) {
      // Preview/Default topology when idle to show collaborative structure
      const sampleRoles = [
        { id: 'agent-planner', label: 'Task Planner', role: 'Decomposition Specialist', depth: 1 },
        { id: 'agent-research', label: 'Web Researcher', role: 'Real-time Grounding', depth: 1 },
        { id: 'agent-coder', label: 'Specialist Coder', role: 'Iterative Implementation', depth: 1 },
        { id: 'agent-verifier', label: 'Output Verifier', role: 'Quality & Consistency Reviewer', depth: 2 },
      ];

      for (const s of sampleRoles) {
        nodes.push({
          id: s.id,
          label: s.label,
          role: s.role,
          type: 'agent',
          status: 'idle',
          depth: s.depth,
          instruction: 'Ready to receive dispatched task from Swarm Lead.',
        });

        links.push({
          id: `lead-${s.id}`,
          source: '__orchestrator__',
          target: s.id,
          kind: 'orchestrates',
          active: false,
        });
      }

      // Chain researcher/coder to verifier
      links.push({
        id: 'code-to-verif',
        source: 'agent-coder',
        target: 'agent-verifier',
        kind: 'depends_on',
        active: false,
      });
    } else {
      // Map real nodes from DAG
      for (const n of rawNodes) {
        const agentId = n.assignedAgentId ?? n.id;
        const perAgent = cost?.perAgent ? cost.perAgent[agentId] : undefined;
        const tokens = perAgent ? (perAgent.input ?? 0) + (perAgent.output ?? 0) : undefined;
        const st: TaskStatus = nodeStatus[n.id] ?? n.status;

        nodes.push({
          id: n.id,
          label: n.agentName?.displayName ?? n.title,
          role: n.agentRole || n.contract?.role || (n.depth === 0 ? 'Root Specialist' : `Spawned Agent (d${n.depth})`),
          type: n.depth > 0 ? 'subagent' : 'agent',
          status: st,
          depth: n.depth,
          instruction: n.instruction,
          result: nodeResults[n.id],
          tokens,
          assignedAgentId: n.assignedAgentId ?? undefined,
        });

        // Link root tasks (or depth 0 / no dependsOn) to the Orchestrator
        if (n.dependsOn.length === 0) {
          links.push({
            id: `orch-${n.id}`,
            source: '__orchestrator__',
            target: n.id,
            kind: 'orchestrates',
            active: st === 'running',
          });
        }

        // Link to blackboard if active or has results
        if (hasBlackboard && (st === 'running' || st === 'done')) {
          links.push({
            id: `${n.id}-bb`,
            source: n.id,
            target: '__blackboard__',
            kind: 'blackboard',
            active: st === 'running',
          });
        }
      }

      // Map DAG dependencies
      for (const e of rawEdges) {
        links.push({
          id: `${e.from}->${e.to}`,
          source: e.from,
          target: e.to,
          kind: e.kind,
          active: (nodeStatus[e.from] === 'running' || nodeStatus[e.to] === 'running'),
        });
      }
    }

    return { nodesData: nodes, linksData: links };
  }, [graph, nodeStatus, nodeResults, blackboard, running, cost]);

  // Main D3 force layout effect
  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;

    const { width, height } = dimensions;
    const svg = d3.select(svgEl);

    // Clear previous elements
    svg.selectAll('*').remove();

    // Defs: gradients, glow filters, arrow markers
    const defs = svg.append('defs');

    // Glow filter
    const glowFilter = defs.append('filter')
      .attr('id', 'swarm-glow')
      .attr('x', '-50%')
      .attr('y', '-50%')
      .attr('width', '200%')
      .attr('height', '200%');
    glowFilter.append('feGaussianBlur')
      .attr('stdDeviation', 4)
      .attr('result', 'coloredBlur');
    const glowMerge = glowFilter.append('feMerge');
    glowMerge.append('feMergeNode').attr('in', 'coloredBlur');
    glowMerge.append('feMergeNode').attr('in', 'SourceGraphic');

    // Arrow markers for links
    defs.append('marker')
      .attr('id', 'arrow-default')
      .attr('viewBox', '0 -5 10 10')
      .attr('refX', 22)
      .attr('refY', 0)
      .attr('markerWidth', 6)
      .attr('markerHeight', 6)
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M0,-4L8,0L0,4')
      .attr('fill', 'var(--color-border-2, #52525b)');

    defs.append('marker')
      .attr('id', 'arrow-active')
      .attr('viewBox', '0 -5 10 10')
      .attr('refX', 22)
      .attr('refY', 0)
      .attr('markerWidth', 7)
      .attr('markerHeight', 7)
      .attr('orient', 'auto')
      .append('path')
      .attr('d', 'M0,-4L8,0L0,4')
      .attr('fill', '#38bdf8');

    // Container <g> that will be zoomed
    const g = svg.append('g').attr('class', 'swarm-graph-content');
    gRef.current = g.node();

    // Set up Zoom behavior
    const zoom = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.35, 2.5])
      .on('zoom', (event) => {
        g.attr('transform', event.transform);
      });

    svg.call(zoom);
    zoomBehaviorRef.current = zoom;

    // Simulation setup
    // Clone nodes and links to allow D3 to mutate x, y, vx, vy
    const nodes: GraphNode[] = nodesData.map((d) => ({ ...d }));
    const links: GraphLink[] = linksData.map((d) => ({ ...d }));

    const simulation = d3.forceSimulation<GraphNode>(nodes)
      .force(
        'link',
        d3.forceLink<GraphNode, GraphLink>(links)
          .id((d) => d.id)
          .distance((d) => (d.kind === 'blackboard' ? 70 : 85))
      )
      .force('charge', d3.forceManyBody().strength(-240))
      .force('center', d3.forceCenter(width / 2, height / 2))
      .force('collision', d3.forceCollide().radius(32))
      .alphaDecay(0.04);

    simulationRef.current = simulation;

    // Link container
    const linkGroup = g.append('g').attr('class', 'links');
    const link = linkGroup
      .selectAll<SVGLineElement, GraphLink>('line')
      .data(links, (d) => d.id)
      .join('line')
      .attr('stroke', (d) => (d.active ? '#38bdf8' : 'var(--color-border-2, #3f3f46)'))
      .attr('stroke-width', (d) => (d.active ? 2 : 1.25))
      .attr('stroke-dasharray', (d) => (d.kind === 'blackboard' ? '4 4' : d.active ? '6 4' : 'none'))
      .attr('marker-end', (d) => (d.active ? 'url(#arrow-active)' : 'url(#arrow-default)'))
      .attr('opacity', 0.85);

    // Particle circles on links for communication flow
    const particleGroup = g.append('g').attr('class', 'particles');
    let particlesData: { id: string; link: GraphLink; t: number; speed: number }[] = [];

    if (particlesActive) {
      particlesData = links.map((l, i) => ({
        id: `p-${l.id}`,
        link: l,
        t: (i * 0.25) % 1,
        speed: l.active ? 0.012 : 0.005,
      }));
    }

    const particleSelection = particleGroup
      .selectAll<SVGCircleElement, typeof particlesData[0]>('circle')
      .data(particlesData, (d) => d.id)
      .join('circle')
      .attr('r', (d) => (d.link.active ? 3.5 : 2.5))
      .attr('fill', (d) => (d.link.active ? '#38bdf8' : '#a1a1aa'))
      .attr('filter', (d) => (d.link.active ? 'url(#swarm-glow)' : 'none'))
      .attr('opacity', (d) => (d.link.active ? 0.95 : 0.5));

    // Nodes container
    const nodeGroup = g.append('g').attr('class', 'nodes');
    const node = nodeGroup
      .selectAll<SVGGElement, GraphNode>('g')
      .data(nodes, (d) => d.id)
      .join('g')
      .attr('class', 'node')
      .attr('cursor', 'grab')
      .on('click', (event, d) => {
        event.stopPropagation();
        setSelectedNode(d);
      });

    // Drag behavior
    const drag = d3.drag<SVGGElement, GraphNode>()
      .on('start', (event, d) => {
        if (!event.active) simulation.alphaTarget(0.3).restart();
        d.fx = d.x;
        d.fy = d.y;
        d3.select(event.sourceEvent.target).attr('cursor', 'grabbing');
      })
      .on('drag', (event, d) => {
        d.fx = event.x;
        d.fy = event.y;
      })
      .on('end', (event, d) => {
        if (!event.active) simulation.alphaTarget(0);
        d.fx = null;
        d.fy = null;
        d3.select(event.sourceEvent.target).attr('cursor', 'grab');
      });

    node.call(drag);

    // Pulse halo for running nodes
    node
      .filter((d) => d.status === 'running')
      .append('circle')
      .attr('r', 24)
      .attr('fill', 'none')
      .attr('stroke', '#38bdf8')
      .attr('stroke-width', 2)
      .attr('stroke-opacity', 0.6)
      .attr('class', 'animate-ping origin-center');

    // Outer glow ring
    node
      .append('circle')
      .attr('r', (d) => (d.type === 'orchestrator' ? 20 : d.type === 'blackboard' ? 18 : 16))
      .attr('fill', (d) => getRoleColor(d.role, d.type).fill)
      .attr('stroke', (d) => getRoleColor(d.role, d.type).stroke)
      .attr('stroke-width', (d) => (d.status === 'running' ? 2.5 : 1.5))
      .attr('filter', (d) => (d.status === 'running' ? 'url(#swarm-glow)' : 'none'))
      .attr('opacity', 0.95);

    // Node icon / glyph
    node
      .append('text')
      .attr('text-anchor', 'middle')
      .attr('dominant-baseline', 'central')
      .attr('font-size', (d) => (d.type === 'orchestrator' ? '12px' : '10px'))
      .attr('fill', '#ffffff')
      .attr('pointer-events', 'none')
      .text((d) => {
        if (d.type === 'orchestrator') return '👑';
        if (d.type === 'blackboard') return '📋';
        if (d.status === 'done') return '✓';
        if (d.status === 'running') return '⚡';
        return '🤖';
      });

    // Node label badge pill (below node circle)
    const labelGroup = node
      .append('g')
      .attr('transform', (d) => `translate(0, ${d.type === 'orchestrator' ? 28 : 24})`)
      .attr('pointer-events', 'none');

    labelGroup
      .append('rect')
      .attr('rx', 4)
      .attr('ry', 4)
      .attr('y', -8)
      .attr('height', 16)
      .attr('fill', 'rgba(15, 17, 23, 0.85)')
      .attr('stroke', 'var(--color-border-1, rgba(255, 255, 255, 0.1))')
      .attr('stroke-width', 0.75);

    const labelText = labelGroup
      .append('text')
      .attr('text-anchor', 'middle')
      .attr('dominant-baseline', 'central')
      .attr('font-size', '10px')
      .attr('font-weight', '500')
      .attr('fill', 'var(--color-text-1, #f4f4f5)')
      .text((d) => (d.label.length > 18 ? `${d.label.slice(0, 16)}…` : d.label));

    // Size the label pill background to text width
    labelGroup.each(function () {
      const textNode = d3.select(this).select('text').node() as SVGTextElement | null;
      if (textNode) {
        const bbox = textNode.getBBox();
        d3.select(this)
          .select('rect')
          .attr('x', -bbox.width / 2 - 4)
          .attr('width', bbox.width + 8);
      }
    });

    // Sub-label for Role
    labelGroup
      .append('text')
      .attr('y', 14)
      .attr('text-anchor', 'middle')
      .attr('font-size', '8.5px')
      .attr('fill', 'var(--color-text-3, #a1a1aa)')
      .text((d) => (d.role.length > 20 ? `${d.role.slice(0, 18)}…` : d.role));

    // Simulation tick callback
    simulation.on('tick', () => {
      link
        .attr('x1', (d) => (d.source as GraphNode).x ?? 0)
        .attr('y1', (d) => (d.source as GraphNode).y ?? 0)
        .attr('x2', (d) => (d.target as GraphNode).x ?? 0)
        .attr('y2', (d) => (d.target as GraphNode).y ?? 0);

      node.attr('transform', (d) => `translate(${d.x ?? 0},${d.y ?? 0})`);

      // Update particle positions along link lines
      if (particlesActive) {
        particleSelection.each(function (p) {
          const s = p.link.source as GraphNode;
          const t = p.link.target as GraphNode;
          if (s.x != null && s.y != null && t.x != null && t.y != null) {
            p.t += p.speed;
            if (p.t > 1) p.t = 0;
            const px = s.x + (t.x - s.x) * p.t;
            const py = s.y + (t.y - s.y) * p.t;
            d3.select(this).attr('cx', px).attr('cy', py);
          }
        });
      }
    });

    // Animate communication flow continuously
    let animId: number;
    if (particlesActive) {
      const animateParticles = () => {
        particleSelection.each(function (p) {
          const s = p.link.source as GraphNode;
          const t = p.link.target as GraphNode;
          if (s.x != null && s.y != null && t.x != null && t.y != null) {
            p.t += p.speed;
            if (p.t > 1) p.t = 0;
            const px = s.x + (t.x - s.x) * p.t;
            const py = s.y + (t.y - s.y) * p.t;
            d3.select(this).attr('cx', px).attr('cy', py);
          }
        });
        animId = requestAnimationFrame(animateParticles);
      };
      animId = requestAnimationFrame(animateParticles);
    }

    return () => {
      simulation.stop();
      if (animId) cancelAnimationFrame(animId);
    };
  }, [dimensions, nodesData, linksData, particlesActive]);

  // Zoom controls
  const handleZoom = useCallback((factor: number) => {
    const svgEl = svgRef.current;
    const zoom = zoomBehaviorRef.current;
    if (!svgEl || !zoom) return;
    d3.select(svgEl).transition().duration(250).call(zoom.scaleBy, factor);
  }, []);

  const handleResetZoom = useCallback(() => {
    const svgEl = svgRef.current;
    const zoom = zoomBehaviorRef.current;
    if (!svgEl || !zoom) return;
    d3.select(svgEl)
      .transition()
      .duration(350)
      .call(zoom.transform, d3.zoomIdentity.translate(0, 0).scale(1));
  }, []);

  return (
    <div
      ref={containerRef}
      className="relative w-full h-[360px] rounded-xl border border-[var(--color-border-1)] bg-[var(--color-surface-1)] overflow-hidden select-none flex flex-col"
    >
      {/* Top Header / Meta Bar */}
      <div className="absolute top-2 left-2.5 z-10 flex items-center gap-2">
        <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium bg-[var(--color-surface-2)] border border-[var(--color-border-1)] text-[var(--color-text-2)] shadow-sm backdrop-blur-md">
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              running ? 'bg-sky-400 animate-pulse' : 'bg-emerald-400'
            }`}
          />
          {running ? 'Swarm Running · Active Flow' : 'Swarm Topology · Synchronized'}
        </span>
        <span className="text-[10.5px] text-[var(--color-text-3)] hidden sm:inline">
          {nodesData.length} agents · {linksData.length} active links
        </span>
      </div>

      {/* Action Toolbar */}
      <div className="absolute top-2 right-2.5 z-10 flex items-center gap-1 bg-[var(--color-surface-2)]/90 backdrop-blur-md border border-[var(--color-border-1)] rounded-lg p-0.5 shadow-sm">
        <button
          type="button"
          onClick={() => setParticlesActive(!particlesActive)}
          className={`p-1.5 rounded-md text-[var(--color-text-2)] hover:text-[var(--color-text-1)] hover:bg-[var(--color-surface-3)] transition-colors ${
            particlesActive ? 'text-sky-500' : ''
          }`}
          title={particlesActive ? 'Pause particle flow animation' : 'Resume particle flow'}
          aria-label="Toggle flow animation"
        >
          {particlesActive ? <Pause size={13} /> : <Play size={13} />}
        </button>
        <div className="w-[1px] h-3 bg-[var(--color-border-1)] my-auto" />
        <button
          type="button"
          onClick={() => handleZoom(1.25)}
          className="p-1.5 rounded-md text-[var(--color-text-2)] hover:text-[var(--color-text-1)] hover:bg-[var(--color-surface-3)] transition-colors"
          title="Zoom in"
          aria-label="Zoom in"
        >
          <ZoomIn size={13} />
        </button>
        <button
          type="button"
          onClick={() => handleZoom(0.8)}
          className="p-1.5 rounded-md text-[var(--color-text-2)] hover:text-[var(--color-text-1)] hover:bg-[var(--color-surface-3)] transition-colors"
          title="Zoom out"
          aria-label="Zoom out"
        >
          <ZoomOut size={13} />
        </button>
        <button
          type="button"
          onClick={handleResetZoom}
          className="p-1.5 rounded-md text-[var(--color-text-2)] hover:text-[var(--color-text-1)] hover:bg-[var(--color-surface-3)] transition-colors"
          title="Reset zoom & center"
          aria-label="Reset zoom"
        >
          <Maximize2 size={13} />
        </button>
      </div>

      {/* Main SVG canvas */}
      <svg
        ref={svgRef}
        width={dimensions.width}
        height={dimensions.height}
        className="w-full h-full cursor-crosshair"
      />

      {/* Selected Node Details Drawer / Popover */}
      <AnimatePresence>
        {selectedNode && (
          <motion.div
            key={selectedNode.id}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.98 }}
            animate={
              reducedMotion
                ? { opacity: 1, transition: { duration: 0.1 } }
                : { opacity: 1, y: 0, scale: 1, transition: { duration: 0.18, ease: EASE_OUT } }
            }
            exit={
              reducedMotion
                ? { opacity: 0, transition: { duration: 0.08 } }
                : { opacity: 0, y: 4, scale: 0.985, transition: { duration: 0.11, ease: EASE_OUT } }
            }
            className="absolute bottom-2 left-2.5 right-2.5 z-20 p-3 rounded-lg border border-[var(--color-border-1)] bg-[var(--color-surface-0)]/95 backdrop-blur-md shadow-lg flex flex-col gap-1.5"
          >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-[var(--color-text-1)] flex items-center gap-1.5">
                <Bot size={14} className="text-sky-500" />
                {selectedNode.label}
              </span>
              <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-500/10 text-blue-600 dark:text-blue-400">
                {selectedNode.role}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-medium uppercase tracking-wider text-[var(--color-text-3)]">
                Status: <strong className="text-[var(--color-text-1)]">{selectedNode.status}</strong>
              </span>
              <button
                type="button"
                onClick={() => setSelectedNode(null)}
                className="text-[11px] text-[var(--color-text-3)] hover:text-[var(--color-text-1)] px-1.5 py-0.5 rounded hover:bg-[var(--color-surface-2)]"
              >
                ✕ Close
              </button>
            </div>
          </div>

          {selectedNode.instruction && (
            <p className="text-[11.5px] leading-relaxed text-[var(--color-text-2)] line-clamp-2">
              {selectedNode.instruction}
            </p>
          )}

          {selectedNode.result && (
            <div className="mt-1 pt-1.5 border-t border-[var(--color-border-1)] flex items-start gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 size={12} className="shrink-0 mt-0.5" />
              <span className="line-clamp-1 text-[var(--color-text-2)] font-mono text-[10.5px]">
                {selectedNode.result}
              </span>
            </div>
          )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bottom Hint */}
      {!selectedNode && (
        <div className="absolute bottom-1.5 left-3 pointer-events-none text-[10px] text-[var(--color-text-3)]/70">
          Tip: Drag nodes to rearrange · Scroll to zoom · Click node to inspect details
        </div>
      )}
    </div>
  );
}
