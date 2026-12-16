dev: dev-api

dev-api:
	npm run dev

dev-ui:
	npm run ui:dev

check:
	npm run check
	npm --prefix ui run check

test:
	npm test

build:
	npm run build
	npm --prefix ui run build

up:
	docker compose up -d --build

down:
	docker compose down

logs:
	docker compose logs -f

.PHONY: dev dev-api dev-ui check test build up down logs
