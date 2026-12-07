import type { Metadata } from 'next';
import { AgentSetup } from '@/components/AgentSetup';

export const metadata: Metadata = { title: 'Set up an agent' };
export default function Connect() { return <AgentSetup />; }
