export const BUSINESS_CONTACT = {
  brandName: 'پارس سرور',
  domain: 'parserver.ir',
  phoneDisplay: '021-28427477',
  phoneRaw: '02128427477',
  phoneHref: 'tel:+982128427477',
  email: 'info@parserver.ir',
  emailHref: 'mailto:info@parserver.ir',
  supportHours: 'پشتیبانی شبانه‌روزی (۲۴ ساعته در ۷ روز هفته)',
  address: null as string | null,
  postalCode: null as string | null,
} as const

export const PUBLIC_LEGAL_LINKS = [
  { to: '/terms', label: 'قوانین و مقررات' },
  { to: '/privacy', label: 'حریم خصوصی' },
  { to: '/contact', label: 'تماس با ما' },
] as const
