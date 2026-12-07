// Stable object, like Next's useRouter (a new object per render would re-run effects forever).
const router = { replace: (u) => location.assign(u), push: (u) => location.assign(u) };
export const useRouter = () => router;
export const usePathname = () => location.pathname;
export const redirect = (u) => location.assign(u);
