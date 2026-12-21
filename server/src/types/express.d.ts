export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthUser;
      sessionTokenHash?: string;
    }
  }
}