import { useEffect, useRef, useState } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { Sidebar } from './Sidebar'
import { Topbar } from './Topbar'
import { IntegrationNotice } from './IntegrationNotice'
import { useAuth } from '../../auth/AuthContext'
import { apiPost, isApiConfigured } from '../../lib/apiClient'
import type { customerPages } from '../../../backend/src/contracts/customer-activity'

const activityPages: Record<string, typeof customerPages[number]> = {
  '/dashboard': 'dashboard', '/servers': 'servers', '/servers/create': 'server_create',
  '/tickets': 'tickets', '/wallet': 'wallet', '/invoices': 'invoices', '/charge-requests': 'charge_requests',
  '/profile/update': 'profile', '/sessions': 'sessions', '/settings': 'settings', '/settings/telegram': 'platform',
  '/ips': 'ips', '/traffic-packages': 'traffic', '/domains': 'domains', '/domains/register': 'domains',
}

export function AppShell() {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const menuButton = useRef<HTMLButtonElement>(null)
  const location = useLocation()
  const { user } = useAuth()
  const lastActivity = useRef('')
  useEffect(() => {
    if (user?.role !== 'user' || !isApiConfigured()) return
    const { pathname } = location
    const page = activityPages[pathname] ?? (/^\/servers\/[^/]+$/.test(pathname) ? 'server_detail' : undefined)
    const visit = `${user.id}:${pathname}`
    if (visit === lastActivity.current) return
    lastActivity.current = visit
    if (page) void apiPost('/customer-activity/page', { page }).catch(() => { /* Activity collection never blocks navigation. */ })
  }, [user?.id, user?.role, location])
  const closeSidebar = () => {
    setSidebarOpen(false)
    if (sidebarOpen) menuButton.current?.focus()
  }

  useEffect(() => {
    setSidebarOpen(false)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [location.pathname])

  return (
    <div className="app-shell">
      <Sidebar open={sidebarOpen} onClose={closeSidebar} />
      <div className="app-shell__main">
        <Topbar menuButton={menuButton} sidebarOpen={sidebarOpen} onOpenSidebar={() => setSidebarOpen(true)} />
        <main className="page-container">
          <IntegrationNotice key={location.pathname} />
          <Outlet />
        </main>
      </div>
    </div>
  )
}
