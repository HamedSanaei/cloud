import { isActiveAdmin } from '../../../backend/src/contracts/account-role'
import { Home, LogOut, Settings, X } from 'lucide-react'
import { useCallback, useEffect, useRef } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { accountLinks, navGroups, settingsLinks } from '../../data/navigation'
import { useToast } from '../ui/Toast'
import { useAuth } from '../../auth/AuthContext'
import { useApiQuery } from '../../hooks/useApiQuery'
import { getIntegrationStatus } from '../../lib/platformClient'
import { getInfrastructureCapabilities, getTicketSummary } from '../../lib/endpoints'
import { customerTicketsChanged } from '../../lib/tickets'
import { formatCount } from '../../lib/format'
import { BRAND_NAME, BrandMark } from '../Brand'
import { LogoutButton } from '../ui/LogoutButton'

export function Sidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { showToast } = useToast()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { logout: endSession, user } = useAuth()
  const integration = useApiQuery(getIntegrationStatus)
  const capabilities = useApiQuery(getInfrastructureCapabilities)
  const { data: ticketSummary, refetch: refreshTickets } = useApiQuery(() =>
    user ? getTicketSummary().then(summary => ({ userId: user.id, unread: summary.unread })) : Promise.resolve(null), [user?.id, pathname])
  const unreadTickets = ticketSummary?.userId === user?.id ? ticketSummary?.unread ?? 0 : 0
  useEffect(() => {
    if (!user?.id) return
    const refresh = () => { if (document.visibilityState !== 'hidden') refreshTickets() }
    const timer = window.setInterval(refresh, 30_000)
    window.addEventListener('focus', refresh)
    window.addEventListener(customerTicketsChanged, refresh)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener(customerTicketsChanged, refresh)
    }
  }, [user?.id, refreshTickets])
  const { trafficPackages, domains } = capabilities.data ?? {}
  const planned: Record<string, boolean | undefined> = {
    '/traffic-packages': trafficPackages && !trafficPackages.enabled && trafficPackages.planned,
    '/domains': domains && !domains.enabled && domains.planned,
  }
  const closeButton = useRef<HTMLButtonElement>(null)
  const focusClose = useCallback(() => closeButton.current?.focus({ preventScroll: true }), [])
  useEffect(() => {
    if (!open) return
    const frame = window.requestAnimationFrame(focusClose)
    return () => window.cancelAnimationFrame(frame)
  }, [open, focusClose])

  const logout = async () => {
    await endSession()
    showToast('از حساب کاربری خارج شدید.')
    onClose()
    navigate('/login', { replace: true })
  }

  return (
    <>
      <button
        type="button"
        className={`sidebar-backdrop ${open ? 'sidebar-backdrop--visible' : ''}`}
        aria-label="بستن منو"
        tabIndex={-1}
        onClick={onClose}
      />
      <aside id="main-sidebar" className={`sidebar ${open ? 'sidebar--open' : ''}`}
        onKeyDown={event => { if (open && event.key === 'Escape') onClose() }}
        onTransitionEnd={event => {
          if (open && event.target === event.currentTarget && event.propertyName === 'transform'
            && !event.currentTarget.contains(document.activeElement)) focusClose()
        }}>
        <div className="sidebar__brand">
          <BrandMark className="brand-mark" />
          <div>
            <strong>{BRAND_NAME}</strong>
            <span className="sidebar__tagline">کنسول مدیریت زیرساخت</span>
          </div>
          <button ref={closeButton} type="button" className="icon-button sidebar__close" onClick={onClose} aria-label="بستن منو">
            <X size={21} />
          </button>
        </div>

        <nav className="sidebar__nav" aria-label="منوی اصلی">
          {navGroups.map((group) => (
            <div className="nav-group" key={group.label}>
              <span className="nav-group__label">{group.label}</span>
              {group.items.map(({ label, path, icon: Icon }) => (
                <NavLink
                  to={path}
                  key={path}
                  onClick={onClose}
                  className={({ isActive }) => `nav-item ${isActive ? 'nav-item--active' : ''}`}
                >
                  <Icon size={19} strokeWidth={1.8} />
                  <span>{label}</span>
                  {path === '/tickets' && unreadTickets > 0 &&
                    <small className="sidebar-ticket-count" aria-label={`${formatCount(unreadTickets)} تیکت خوانده‌نشده`}>{formatCount(unreadTickets)}</small>}
                  {planned[path] && <small className="infrastructure-planned">به‌زودی</small>}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className="sidebar__account">
          <NavLink to="/" end className="nav-item nav-item--compact" onClick={onClose}><Home size={18} /><span>صفحه اصلی سایت</span></NavLink>
          {accountLinks.map(({ label, path, icon: Icon }) => (
            <NavLink
              to={path}
              key={path}
              onClick={onClose}
              className={({ isActive }) => `nav-item nav-item--compact ${isActive ? 'nav-item--active' : ''}`}
            >
              <Icon size={18} />
              <span>{label}</span>
            </NavLink>
          ))}
          {isActiveAdmin(user) && <NavLink to="/admin" onClick={onClose} className="nav-item nav-item--compact"><Settings size={18} /><span>مدیریت سایت</span></NavLink>}
          {integration.data?.enabled && (
            <details className="sidebar-settings">
              <summary className="nav-item nav-item--compact"><Settings size={18} /><span>اتصال‌ها و مدیریت پلتفرم</span></summary>
              {settingsLinks.map(({ label, path, icon: Icon }) => <NavLink to={path} key={path} onClick={onClose} className={({ isActive }) => `nav-item nav-item--compact ${isActive ? 'nav-item--active' : ''}`}><Icon size={17} /><span>{label}</span></NavLink>)}
            </details>
          )}
          <LogoutButton className="nav-item nav-item--compact" onClick={() => void logout()}>
            <LogOut size={18} />
            <span>خروج</span>
          </LogoutButton>
        </div>

        <NavLink to="/changelog" className="sidebar__version" onClick={onClose}>نسخه ۱.۰.۰</NavLink>
      </aside>
    </>
  )
}
