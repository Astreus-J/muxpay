import type { ReactNode } from "react";
import { Route, Routes } from "react-router-dom";
import { Layout } from "./components/Layout.js";
import { CustomerDetailPage } from "./pages/CustomerDetailPage.js";
import { CustomersPage } from "./pages/CustomersPage.js";
import { NotFoundPage } from "./pages/NotFoundPage.js";
import { OverviewPage } from "./pages/OverviewPage.js";
import { PaymentDetailPage } from "./pages/PaymentDetailPage.js";
import { PaymentsPage } from "./pages/PaymentsPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { ConnectScreen } from "./session/ConnectScreen.js";
import { SessionProvider, useSession } from "./session/SessionContext.js";

/** The routed shell. Without a verified session only the connect screen is shown. */
export function AppRoutes(): ReactNode {
  const { session } = useSession();
  if (session === null) return <ConnectScreen />;

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<OverviewPage />} />
        <Route path="payments" element={<PaymentsPage />} />
        <Route path="payments/:id" element={<PaymentDetailPage />} />
        <Route path="customers" element={<CustomersPage />} />
        <Route path="customers/:id" element={<CustomerDetailPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

export function App(): ReactNode {
  return (
    <SessionProvider>
      <AppRoutes />
    </SessionProvider>
  );
}
