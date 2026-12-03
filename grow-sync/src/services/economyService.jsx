import api from './apiClient';
export const getEconomyCampaigns = async () => (await api.get('/economy/campaigns')).data;
export const getEconomySummary = async (campaignId) => (
  await api.get('/economy/summary', { params: { campaign_id: campaignId } })
).data;
export const getEconomyByCrop = async (campaignId, cropId) => (
  await api.get('/economy/by-crop', { params: { campaign_id: campaignId, crop_id: cropId } })
).data;
