MODULES := $(strip $(shell ./lib/check-modules.sh))
ifeq ($(MODULES),)
$(error unable to derive check modules from inventory.yaml; run ./lib/check-modules.sh for details)
endif

.PHONY: check $(addsuffix -check,$(MODULES)) web-install web-dev web-build web-test web-docker-smoke

# 巡检全部（统一入口保证 WARN/FAIL 不会阻断后续模块）
check:
	./check.sh

# 每个模块入口都从 inventory.yaml 的 checks[] 绑定派生。
define CHECK_template
$(1)-check:
	./checks/$(1)/check.sh
endef
$(foreach module,$(MODULES),$(eval $(call CHECK_template,$(module))))

web-install:
	mise run install

web-dev:
	mise run dev

web-build:
	mise run build

web-test:
	mise run test

web-docker-smoke:
	mise run docker-smoke
