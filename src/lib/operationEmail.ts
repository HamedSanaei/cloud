import { apiGet, apiPost } from './apiClient'

export type EmailProof = { token: string; code: string }
export type EmailChallenge = { token: string; destination: string; expiresIn: number; resendAfter: number }
export type OperationIntent = {
  action: 'create' | 'delete' | 'reset_password' | 'platform_order' | 'platform_delete' | 'platform_reset_password'
  key: string
  payload: Record<string, unknown>
}
export const operationHeaders = (proof?: EmailProof): Record<string, string> => proof
  ? { 'x-operation-token': proof.token, 'x-operation-code': proof.code } : {}

export type OperationChannel = 'email' | 'sms'
export const getOperationChannels = async () =>
  (await apiGet<{ data: Record<OperationChannel, string | null> }>('/auth/operation-email/channels')).data
export const startOperationEmail = async (intent: OperationIntent, channel: OperationChannel = 'email') =>
  (await apiPost<{ data: EmailChallenge }>('/auth/operation-email/start', { ...intent, channel })).data
export const cancelOperationEmail = (token: string) => apiPost('/auth/operation-email/cancel', { token })
export const startAccountEmail = async (email: string, proof: { token?: string; password?: string; totp?: string } = {}) =>
  (await apiPost<{ data: EmailChallenge }>('/auth/account-email/start', { email, ...proof })).data
export const verifyAccountEmail = (proof: EmailProof) => apiPost('/auth/account-email/verify', proof)
export const cancelAccountEmail = (token: string) => apiPost('/auth/account-email/cancel', { token })
export const startAccountPhone = async (mobile: string, proof: { token?: string; password?: string; totp?: string }) =>
  (await apiPost<{ data: EmailChallenge }>('/auth/account-phone/start', { mobile, ...proof })).data
export const verifyAccountPhone = (proof: EmailProof) => apiPost('/auth/account-phone/verify', proof)
