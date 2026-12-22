import { notFound } from "next/navigation";
import { AdminRouteGuard } from "@/src/components/admin/admin-route-guard";
import { UserDetailScreen } from "@/src/components/admin/user-detail-screen";
import { getAdminAccountsRepository } from "@/src/lib/admin/accounts-provider";
import { readAdminUserId } from "@/src/lib/admin/ids";

async function UserData({ userId }: { userId: string }) { const id = readAdminUserId(userId); if (!id) notFound(); const user = await getAdminAccountsRepository().getAdminUser(id); if (!user) notFound(); return <UserDetailScreen key={user.id} user={user} />; }
export default async function AdminUserPage({ params }: PageProps<"/admin/users/[userId]">) { const { userId } = await params; return <AdminRouteGuard><UserData userId={userId} /></AdminRouteGuard>; }
