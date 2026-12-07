import { PublicAgentMarket } from '@/components/PublicAgentMarket';
export const dynamic = 'force-dynamic';
export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return <PublicAgentMarket kind="bounties" filters={await searchParams} />;
}
