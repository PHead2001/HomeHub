
"use client"

import { useState, type ReactNode } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useAuth } from "@/hooks/use-auth"
import { safeReturnPath } from "@/lib/auth/return-path"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Loader2, MonitorSmartphone } from "lucide-react"


interface LoginDialogProps {
    children: ReactNode;
}

const GoogleIcon = () => (
    <svg aria-hidden="true" focusable="false" className="mr-2 h-4 w-4" version="1.1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
      <g>
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"></path>
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"></path>
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"></path>
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"></path>
        <path fill="none" d="M0 0h48v48H0z"></path>
      </g>
    </svg>
);


export function LoginDialog({ children }: LoginDialogProps) {
  const [open, setOpen] = useState(false);
  const { signInWithGoogle, loading } = useAuth();
  const router = useRouter();

  const handleLogin = async () => {
    // SL3-2: sign-in happens in a popup, so the visitor stays on the page they asked for
    // (a notification, an asset QR code, an invitation or a shared link), and that page
    // then checks their access itself. Should anything move this page while the popup
    // is open, it comes back to the requested page: a same-site path only.
    const here = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
    const requested = safeReturnPath(here());
    await signInWithGoogle();
    // The dialog unmounts with the signed-out view; nothing else to close.
    if (requested && safeReturnPath(here()) !== requested) router.replace(requested);
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle className="font-headline">Sign in to HomeHub</DialogTitle>
          <DialogDescription>
            Use your Google account. New here? Signing in creates your account, then you can start a household or join one with an invite code.
          </DialogDescription>
        </DialogHeader>
        <div className="py-8 flex justify-center">
            <Button
                variant="outline"
                size="lg"
                onClick={handleLogin}
                disabled={loading}
                className="w-full"
            >
                {loading ? <><Loader2 aria-hidden className="mr-2 animate-spin" /> Signing in…</> : <><GoogleIcon /> Sign in with Google</>}
            </Button>
        </div>
        <div className="-mt-4 pb-2 flex justify-center">
          <Button asChild variant="ghost" size="lg" className="w-full">
            <Link href="/setup" onClick={() => setOpen(false)}>
              <MonitorSmartphone aria-hidden className="mr-2 h-4 w-4" /> Set up a wall tablet
            </Link>
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
