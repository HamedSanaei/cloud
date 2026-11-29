import { HetznerPage } from './pages/HetznerPage'
import { SystemSmsSettings } from './admin/SystemSmsSettings'
import { Navigate, Route, Routes } from 'react-router-dom'
import { AppShell } from './components/layout/AppShell'
import { ChargeRequestsPage, InvoicesPage, WalletPage } from './pages/FinancePages'
import { ChangelogPage } from './pages/ChangelogPage'
import { DashboardPage } from './pages/DashboardPage'
import { DomainsPage, IpsPage, ServersPage, TrafficPackagesPage } from './pages/InfrastructurePages'
import { NotFoundPage } from './pages/NotFoundPage'
import { ProfileGuardPage, ProfilePage, SessionsPage, SettingsPage } from './pages/AccountPages'
import { TicketsPage } from './pages/TicketsPage'
import { CreateServerPage, RegisterDomainPage } from './pages/WizardPages'
import { ServerDetailsPage } from './pages/ServerDetailsPage'
import { ProtectedRoute } from './auth/AuthContext'
import { AuthPage, GoogleCallbackPage } from './pages/AuthPages'
import { LandingPage } from './pages/LandingPage'
import { TelegramSettingsPage } from './pages/TelegramSettingsPage'
import { PlatformAdminPage } from './pages/PlatformAdminPage'
import { AdminLayout } from './admin/AdminLayout'
import { AdminDatacenters } from './admin/AdminDatacenters'
import { SystemOutboundProxies } from './admin/SystemOutboundProxies'
import { AdminTickets } from './admin/AdminTickets'
import { SystemSettingsLayout, SystemGateway, SystemLogs, SystemFinance, SystemBackups, SystemPrimaryIpv4Pricing, SystemIranTariffs, SystemAdminRoles, SystemTicketEmail } from './admin/SystemSettings'
import { SystemHetznerMargin } from './admin/SystemHetznerMargin'
import { AdminOverview, AdminOrders, AdminOrderPage, AdminUsers, AdminUserPage, AdminUserServers, AdminServers, AdminServerPage, AdminTabaPay } from './admin/AdminPages'

export function App({ initialTariffs }: { initialTariffs?: string } = {}) {
  return (
    <Routes>
      <Route index element={<LandingPage initialTariffs={initialTariffs} />} />
      <Route caseSensitive path="hetzner" element={<HetznerPage initialTariffs={initialTariffs} />} />
      <Route path="login" element={<AuthPage key="login" intent="login" />} />
      <Route path="register" element={<AuthPage key="register" intent="register" />} />
      <Route path="forgot-password" element={<AuthPage key="forgot" intent="forgot" />} />
      <Route path="auth/callback" element={<GoogleCallbackPage />} />
      <Route path="admin" element={<AdminLayout />}>
        <Route index element={<AdminOverview />} />
        <Route path="orders" element={<AdminOrders />} />
        <Route path="orders/:id" element={<AdminOrderPage />} />
        <Route path="users" element={<AdminUsers />} />
        <Route path="users/:id" element={<AdminUserPage />} />
        <Route path="users/:id/servers" element={<AdminUserServers />} />
        <Route path="servers" element={<AdminServers />} />
        <Route path="datacenters" element={<AdminDatacenters />} />
        <Route path="tickets" element={<AdminTickets />} />
        <Route path="settings" element={<SystemSettingsLayout />}>
          <Route path="ticket-email" element={<SystemTicketEmail />} />
          <Route path="admin-roles" element={<SystemAdminRoles />} />
          <Route path="hetzner-margin" element={<SystemHetznerMargin />} />
          <Route path="outbound" element={<SystemOutboundProxies />} />
          <Route path="primary-ipv4" element={<SystemPrimaryIpv4Pricing />} />
          <Route path="sms" element={<SystemSmsSettings />} />
          <Route path="iran-tariffs" element={<SystemIranTariffs />} />
          <Route index element={<Navigate to="gateway" replace />} />
          <Route path="gateway" element={<SystemGateway />} /><Route path="logs" element={<SystemLogs />} />
          <Route path="backups" element={<SystemBackups />} /><Route path="finance" element={<SystemFinance />} />
          <Route path="tabapay" element={<AdminTabaPay />} />
        </Route>
        <Route path="servers/:id" element={<AdminServerPage />} />
        <Route path="*" element={<Navigate to="/admin" replace />} />
      </Route>
      <Route element={<ProtectedRoute />}>
        <Route element={<AppShell />}>
          <Route path="dashboard" element={<DashboardPage />} />
          <Route path="platform" element={<Navigate to="/settings/telegram" replace />} />
          <Route path="tickets" element={<TicketsPage />} />
          <Route path="wallet" element={<WalletPage />} />
          <Route path="invoices" element={<InvoicesPage />} />
          <Route path="charge-requests" element={<ChargeRequestsPage />} />
          <Route path="servers" element={<ServersPage />} />
          <Route path="servers/create" element={<CreateServerPage />} />
          <Route path="servers/:id" element={<ServerDetailsPage />} />
          <Route path="ips" element={<IpsPage />} />
          <Route path="traffic-packages" element={<TrafficPackagesPage />} />
          <Route path="domains" element={<DomainsPage />} />
          <Route path="domains/register" element={<RegisterDomainPage />} />
          <Route path="profile/update" element={<ProfilePage />} />
          <Route path="sessions" element={<SessionsPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="settings/telegram" element={<TelegramSettingsPage />} />
          <Route path="settings/platform-admin" element={<PlatformAdminPage />} />
          <Route path="changelog" element={<ChangelogPage />} />
          <Route path="guard-preview" element={<ProfileGuardPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  )
}
