export function maskMobile(mobile: string): string {
  const local = mobile.startsWith('+98') ? `0${mobile.slice(3)}` : mobile
  return local.length >= 9 ? `${local.slice(0, 5)}***${local.slice(-3)}` : '***'
}

export function maskEmail(email: string): string {
  const separator = email.lastIndexOf('@')
  if (separator < 1) return '***'
  const local = Array.from(email.slice(0, separator))
  const prefix = local.length >= 5 ? 2 : local.length >= 2 ? 1 : 0
  const suffix = local.length >= 5 ? 2 : local.length >= 3 ? 1 : 0
  return `${local.slice(0, prefix).join('')}***${suffix ? local.slice(-suffix).join('') : ''}${email.slice(separator)}`
}
