export type UserRole = 'admin' | 'student';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
}

export interface UserContext {
  userId: string;
  role: UserRole;
  user?: AuthUser;
}
