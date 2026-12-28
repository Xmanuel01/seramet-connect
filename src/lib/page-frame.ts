/**
 * Pages that render without the signed-in app around them (guest ordering and the sign-in
 * pages). The root route keeps the same list: these pages have no AppProvider, so an error
 * there can't be shown inside the app's navigation.
 */
export function isOutsideApp(pathname: string) {
  return (
    pathname.startsWith("/guest/") ||
    pathname === "/login" ||
    pathname === "/staff-login" ||
    pathname === "/register" ||
    pathname === "/reset-password" ||
    pathname === "/pos-login"
  );
}
