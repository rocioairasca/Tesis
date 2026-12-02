import api from './apiClient';
export const getEconomyCampaigns = async () => (await api.get('/economy/campaigns')).data;
export const getEconomySummary = async (campaignId) => (
  await api.get('/economy/summary', { params: { campaign_id: campaignId } })
).data;
