import 'next-auth';
import 'next-auth/jwt';

declare module 'next-auth' {
  interface User {
    memberId?: string | null;
    role?: string | null;
    twoFactorPending?: boolean;
  }
  interface Session {
    user: {
      id: string; // always merchantId
      email: string;
      name: string;
      memberId?: string | null;
      role?: string | null;
      disabled?: boolean;
      twoFactorPending?: boolean;
    };
  }
}

declare module 'next-auth/jwt' {
  interface JWT {
    memberId?: string | null;
    role?: string | null;
    disabled?: boolean;
    twoFactorPending?: boolean;
  }
}
