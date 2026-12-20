import { Mail, MapPin, Phone, Clock3 } from 'lucide-react'
import { BUSINESS_CONTACT } from './contact'

export function FooterContactDetails() {
  return (
    <address className="landing-footer-contact" aria-label="اطلاعات تماس پارس سرور">
      <div className="landing-footer-contact__item">
        <Phone size={15} aria-hidden="true" />
        <span>تلفن پشتیبانی:</span>
        <a href={BUSINESS_CONTACT.phoneHref}><bdi dir="ltr">{BUSINESS_CONTACT.phoneDisplay}</bdi></a>
      </div>
      <div className="landing-footer-contact__item">
        <Mail size={15} aria-hidden="true" />
        <span>ایمیل:</span>
        <a href={BUSINESS_CONTACT.emailHref}><bdi dir="ltr">{BUSINESS_CONTACT.emailDisplay}</bdi></a>
      </div>
      <div className="landing-footer-contact__item">
        <Clock3 size={15} aria-hidden="true" />
        <span>ساعت پاسخگویی:</span>
        <bdi dir="rtl">{BUSINESS_CONTACT.supportHours}</bdi>
      </div>
      {BUSINESS_CONTACT.address && (
        <div className="landing-footer-contact__item">
          <MapPin size={15} aria-hidden="true" />
          <span>نشانی: {BUSINESS_CONTACT.address}</span>
        </div>
      )}
      {BUSINESS_CONTACT.postalCode && (
        <div className="landing-footer-contact__item">
          <span>کد پستی:</span>
          <bdi dir="ltr">{BUSINESS_CONTACT.postalCode}</bdi>
        </div>
      )}
    </address>
  )
}
