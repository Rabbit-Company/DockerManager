ALTER TABLE firewall_policies ADD COLUMN ssh_allow text NOT NULL DEFAULT '';
ALTER TABLE firewall_policies ADD COLUMN ssh_rate integer NOT NULL DEFAULT 0;
