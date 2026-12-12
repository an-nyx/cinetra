import { FC } from "react";
import { useAuth } from "./hooks/use-auth.tsx";
import {
  createBrowserRouter,
  Navigate,
  useRouteError,
  
} from "react-router";
import { RouterProvider } from "react-router/dom";


import ShowsPage from "./pages/shows-page.tsx";
import MoviesPage from "./pages/Movies-page.tsx";
import LoginPage from "./pages/login-page.tsx";
import SignupPage from "./pages/signup-page.tsx";
import WelcomePage from "./pages/welcome-page.tsx";
import UpcomingPage from "./pages/upcoming-page.tsx";
import { AuthProvider } from "./context/auth-context.tsx";
import { ThemeProvider } from "./components/theme-provider.tsx";
import AppToaster from "./components/app-toaster.tsx";
import HomePage from "./pages/home-page.tsx";
import StatsPage from "./pages/stats-page.tsx";
import { LanguageProvider, T } from "./i18n";
import CelebrationLayer from "./components/celebration-layer.tsx";

const router = createBrowserRouter([
  {
    path: "/",
    errorElement: <RouteRecovery />,
    element: (
      <ProtectedRoute>
        <HomePage />
      </ProtectedRoute>
    ),
    children: [
      {
        index: true,
        element: <WelcomePage />,
      },
      {
        path: "/shows",
        element: <ShowsPage />,
      },
      {
        path: "/upcoming",
        element: <UpcomingPage />,
      },
      {
        path: "/movies",
        element: <MoviesPage />,
      },
    ],
  },
  {
    // My Cinema Stats: a standalone screen with its own back button, so the four bottom tabs stay exactly as they are.
    path: "/stats",
    errorElement: <RouteRecovery />,
    element: (
      <ProtectedRoute>
        <StatsPage />
      </ProtectedRoute>
    ),
  },
  {
    path: "/login",
    element: <LoginPage />,
  },
  {
    path: "/signup",
    element: <SignupPage />,
  },
]);

function RouteRecovery() {
  const error = useRouteError();
  console.error('Cinetra route error', error);
  return <main className="flex min-h-[100dvh] items-center justify-center bg-background px-5 py-10 text-foreground"><section className="w-full max-w-md rounded-2xl border bg-card p-6 text-center shadow-lg"><p className="cinema-eyebrow">Cinetra</p><h1 className="mt-3 text-2xl font-semibold"><T>This page could not be opened</T></h1><p className="mt-2 text-sm text-muted-foreground"><T>Your library data is still saved. Try again or return to your home page.</T></p><div className="mt-5 flex justify-center gap-3"><button className="min-h-11 rounded-xl border px-4 text-sm font-medium" onClick={() => window.location.reload()}><T>Reload</T></button><a className="inline-flex min-h-11 items-center rounded-xl bg-primary px-4 text-sm font-medium text-primary-foreground" href="/"><T>Go to Home</T></a></div></section></main>;
}

const App: FC = () => {
  return (
    <LanguageProvider><ThemeProvider defaultTheme="dark" storageKey="vite-ui-theme">
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
      <CelebrationLayer />
      <AppToaster />
    </ThemeProvider></LanguageProvider>
  );
};

function ProtectedRoute({ children }: { children: JSX.Element }) {
  const { isAuthenticated } = useAuth();
  if (!isAuthenticated) {
    console.log("you're not authenticated!");
    return <Navigate to="/login" replace />;
  }
  return children;
}

export default App;
