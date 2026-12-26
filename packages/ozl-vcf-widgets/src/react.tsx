import { useEffect, useRef } from 'react';
import {
  renderAfSpectrum,
  renderAncestryComparison,
  renderConsequenceBar,
  renderDensityBrush,
  renderGenotypeCanvas,
  renderVariantLollipop,
} from './svg-renderers.js';
import type { AfBucketId, ImpactCategory, VisualVariant } from './types.js';

export function VariantLollipopTrack(props: {
  variants: VisualVariant[];
  regionStart: number;
  regionEnd: number;
  selectedPos?: number | null;
  height?: number;
  onSelectVariant?: (v: VisualVariant) => void;
  onBrushRange?: (start: number, end: number) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    renderVariantLollipop(ref.current, props);
  }, [props.variants, props.regionStart, props.regionEnd, props.selectedPos, props.height, props.onSelectVariant, props.onBrushRange]);
  return <div ref={ref} style={{ width: '100%' }} />;
}

export function VariantDensityBrush(props: {
  variants: VisualVariant[];
  regionStart: number;
  regionEnd: number;
  height?: number;
  onBrushRange?: (start: number, end: number) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    renderDensityBrush(ref.current, props);
  }, [props.variants, props.regionStart, props.regionEnd, props.height, props.onBrushRange]);
  return <div ref={ref} style={{ width: '100%' }} />;
}

export function AlleleFrequencySpectrum(props: {
  variants: VisualVariant[];
  activeBucket: AfBucketId;
  onSelectBucket?: (bucket: AfBucketId) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    renderAfSpectrum(ref.current, props);
  }, [props.variants, props.activeBucket, props.onSelectBucket]);
  return <div ref={ref} style={{ width: '100%' }} />;
}

export function ConsequenceBreakdownBar(props: {
  variants: VisualVariant[];
  activeCategory: ImpactCategory | 'all';
  onSelectCategory?: (cat: ImpactCategory | 'all') => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    renderConsequenceBar(ref.current, props);
  }, [props.variants, props.activeCategory, props.onSelectCategory]);
  return <div ref={ref} style={{ width: '100%' }} />;
}

export function AncestryComparisonChart(props: { variant: VisualVariant }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    renderAncestryComparison(ref.current, props.variant);
  }, [props.variant]);
  return <div ref={ref} style={{ width: '100%' }} />;
}

export function GenotypeHaplotypeStrip(props: {
  contig: string;
  pos: number;
  gtStrings: string[];
  sampleNames: string[];
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    renderGenotypeCanvas(ref.current, props);
  }, [props.contig, props.pos, props.gtStrings, props.sampleNames]);
  return <div ref={ref} style={{ width: '100%' }} />;
}
